import { describe, expect, jest, mock, spyOn, test } from 'bun:test';

/** One process, no Redis: what a caller passes when it runs a schedule alone. */
const local = { coordination: 'single-runner', namespace: 'test:schedule' } as const;

describe('Schedule', () => {
	test('returns every-minute tasks', async () => {
		mock.restore();

		const { Schedule } = await import('@getstrata/core/scheduler/schedule');

		const schedule = new Schedule();

		schedule.command('* * * * *', 'heartbeat', () => undefined);

		expect(schedule.dueTasks(new Date('2026-01-01T12:34:00Z'))).toHaveLength(1);
	});

	test('runs */N minute tasks and rejects unsupported cron', async () => {
		mock.restore();

		const { Schedule } = await import('@getstrata/core/scheduler/schedule');

		const schedule = new Schedule();

		schedule.command('*/5 * * * *', 'every-five', () => undefined);

		expect(schedule.dueTasks(new Date('2026-01-01T12:00:00Z'))).toHaveLength(1);
		expect(schedule.dueTasks(new Date('2026-01-01T12:01:00Z'))).toHaveLength(0);
		expect(() => schedule.command('0 2 * *', 'broken', () => undefined)).toThrow(
			/Unsupported schedule expression/,
		);
	});

	test('uses Bun.cron.parse for hourly and daily expressions', async () => {
		mock.restore();

		const { Schedule, runDueScheduledTasks } = await import('@getstrata/core/scheduler/schedule');

		const schedule = new Schedule();

		const midHour = mock(() => undefined);

		schedule.command('15 3 * * *', 'mid-hour', midHour);
		schedule.command('@hourly', 'hourly', () => undefined);

		expect(schedule.dueTasks(new Date('2026-01-01T03:15:00Z')).map((task) => task.name)).toEqual([
			'mid-hour',
		]);
		expect(schedule.dueTasks(new Date('2026-01-01T13:00:00Z')).map((task) => task.name)).toEqual([
			'hourly',
		]);
		expect(schedule.dueTasks(new Date('2026-01-01T12:34:00Z'))).toHaveLength(0);

		expect(await runDueScheduledTasks(schedule, new Date('2026-01-01T03:15:00Z'), local)).toBe(1);
		expect(midHour).toHaveBeenCalledTimes(1);
	});
});

test('scheduler stop finishes the active task without admitting another due task', async () => {
	mock.restore();
	const { Schedule, runDueScheduledTasks } = await import('@getstrata/core/scheduler/schedule');

	const schedule = new Schedule();

	const controller = new AbortController();

	let release!: () => void;

	let entered!: () => void;

	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});

	const started = new Promise<void>((resolve) => {
		entered = resolve;
	});

	let completed = false;

	let second = false;

	schedule.command('* * * * *', 'active', async () => {
		entered();
		await gate;
		completed = true;
	});
	schedule.command('* * * * *', 'not-admitted', () => {
		second = true;
	});
	const running = runDueScheduledTasks(schedule, new Date(), {
		...local,
		signal: controller.signal,
	});

	await started;
	controller.abort();
	expect(completed).toBe(false);
	release();
	expect(await running).toBe(1);
	expect(completed).toBe(true);
	expect(second).toBe(false);
});

test('single-runner deduplicates the minute and supplies a stable per-task occurrence identity', async () => {
	mock.restore();
	const { Schedule, runDueScheduledTasks } = await import('@getstrata/core/scheduler/schedule');

	const ids: string[] = [];

	const schedule = new Schedule()
		.command('* * * * *', 'one', async (context) => {
			ids.push(context.occurrenceId);
			expect(context.scheduledAt.getUTCSeconds()).toBe(0);
			expect(context.signal.aborted).toBe(false);
			await context.assertOwnership();
		})
		.command('* * * * *', 'two', (context) => {
			ids.push(context.occurrenceId);
		});

	const now = new Date();

	expect(await runDueScheduledTasks(schedule, now, local)).toBe(2);
	expect(await runDueScheduledTasks(schedule, now, local)).toBe(0);
	expect(new Set(ids).size).toBe(2);
	expect(() => schedule.command('* * * * *', 'one', () => {})).toThrow('unique');
	expect(() => schedule.command('* * * * *', '   ', () => {})).toThrow('nonempty');
	expect(() => schedule.command('* * * * *', 'x'.repeat(201), () => {})).toThrow();
});

test('lease loss aborts the handler and cannot count its side effect as completed', async () => {
	mock.restore();
	const { Schedule, runDueScheduledTasks, SchedulerLeaseLostError } =
		await import('@getstrata/core/scheduler/schedule');

	let acknowledged = false;

	let released = false;

	const store = {
		acquire: async () => true,
		renew: async () => false,
		complete: async () => {
			acknowledged = true;

			return true;
		},
		fail: async () => {
			released = true;

			return false;
		},
		release: async () => {},
	};

	const schedule = new Schedule().command(
		'* * * * *',
		'lost',
		async ({ signal, assertOwnership }) => {
			await new Promise<void>((resolve) =>
				signal.addEventListener('abort', () => resolve(), { once: true }),
			);
			expect(signal.reason).toBeInstanceOf(SchedulerLeaseLostError);
			await expect(assertOwnership()).rejects.toBeInstanceOf(SchedulerLeaseLostError);
		},
	);

	const failure = await runDueScheduledTasks(schedule, new Date(), {
		...local,
		leaseStore: store,
		leaseMs: 100,
		renewalMs: 10,
	}).catch((error: unknown) => error);

	expect(failure).toBeInstanceOf(AggregateError);
	expect((failure as AggregateError).errors).toHaveLength(1);
	expect((failure as AggregateError).errors[0]).toBeInstanceOf(SchedulerLeaseLostError);
	expect(acknowledged).toBe(false);
	expect(released).toBe(true);
});

test('admission shutdown during a delayed claim releases it without invoking the task', async () => {
	mock.restore();
	const { Schedule, runDueScheduledTasks } = await import('@getstrata/core/scheduler/schedule');

	const admission = new AbortController();

	let ran = false;

	let released = false;

	const store = {
		acquire: async () => {
			admission.abort();

			return true;
		},
		renew: async () => true,
		complete: async () => true,
		fail: async () => {
			throw new Error('An occurrence that never started is not recorded as failed.');
		},
		release: async () => {
			released = true;
		},
	};

	expect(
		await runDueScheduledTasks(
			new Schedule().command('* * * * *', 'task', () => {
				ran = true;
			}),
			new Date(),
			{ ...local, signal: admission.signal, leaseStore: store },
		),
	).toBe(0);
	expect(ran).toBe(false);
	expect(released).toBe(true);
});

test('Redis failure never silently executes through a local fallback', async () => {
	mock.restore();
	const { createSchedulerLeaseStore, Schedule, runDueScheduledTasks } =
		await import('@getstrata/core/scheduler/schedule');

	let ran = false;

	const schedule = new Schedule().command('* * * * *', 'task', () => {
		ran = true;
	});

	const settings = {
		coordination: 'redis',
		namespace: local.namespace,
		redisUrl: 'redis://127.0.0.1:1',
		leaseMs: 100,
		commandTimeoutMs: 20,
	} as const;

	const leaseStore = createSchedulerLeaseStore(settings);

	try {
		await expect(
			runDueScheduledTasks(schedule, new Date(), { ...settings, leaseStore }),
		).rejects.toThrow();
	} finally {
		leaseStore?.close();
	}

	expect(ran).toBe(false);
	await expect(runDueScheduledTasks(schedule, new Date(NaN), local)).rejects.toThrow('date');
	await expect(
		runDueScheduledTasks(schedule, new Date(), { ...local, leaseMs: 99 }),
	).rejects.toThrow('leaseMs');
	await expect(
		runDueScheduledTasks(schedule, new Date(), { ...local, leaseMs: 100, renewalMs: 50 }),
	).rejects.toThrow('renewalMs');
});

test('a lease store is built only for Redis coordination, from settings the caller passes', async () => {
	mock.restore();
	const { createSchedulerLeaseStore, RedisSchedulerLeaseStore } =
		await import('@getstrata/core/scheduler/schedule');

	expect(createSchedulerLeaseStore(local)).toBeUndefined();

	const redis = { coordination: 'redis', namespace: local.namespace } as const;

	const store = createSchedulerLeaseStore({ ...redis, redisUrl: ' redis://127.0.0.1:1 ' });

	expect(store).toBeInstanceOf(RedisSchedulerLeaseStore);
	store?.close();

	// Each input class the settings reject, before any connection opens.
	expect(() => createSchedulerLeaseStore(redis)).toThrow(
		'Redis scheduler coordination requires REDIS_URL.',
	);
	expect(() => createSchedulerLeaseStore({ ...redis, redisUrl: '   ' })).toThrow(
		'Redis scheduler coordination requires REDIS_URL.',
	);
	expect(() =>
		createSchedulerLeaseStore({
			...redis,
			redisUrl: 'redis://127.0.0.1:1',
			leaseMs: 300,
			commandTimeoutMs: 101,
		}),
	).toThrow('Invalid scheduler commandTimeoutMs.');
	expect(() =>
		createSchedulerLeaseStore({ ...redis, redisUrl: 'redis://127.0.0.1:1', leaseMs: 99 }),
	).toThrow('Invalid scheduler leaseMs.');
	expect(() => createSchedulerLeaseStore({ ...redis, namespace: ' ' })).toThrow(
		'Invalid scheduler namespace.',
	);
	expect(() => createSchedulerLeaseStore({ ...redis, coordination: 'memory' as never })).toThrow(
		'Unsupported scheduler coordination.',
	);
});

test('invalid namespace and JavaScript task handlers fail before admission', async () => {
	mock.restore();
	const { Schedule, runDueScheduledTasks } = await import('@getstrata/core/scheduler/schedule');

	const schedule = new Schedule();

	expect(() => schedule.command('* * * * *', 'invalid', null as never)).toThrow('handler');
	schedule.command('* * * * *', 'task', () => {});
	await expect(
		runDueScheduledTasks(schedule, new Date(), { ...local, namespace: ' ' }),
	).rejects.toThrow('namespace');
});

test('a schedule caps its task count and exposes a defensive task list copy', async () => {
	mock.restore();
	const { Schedule } = await import('@getstrata/core/scheduler/schedule');

	const schedule = new Schedule();

	for (let index = 0; index < 4096; index++) {
		schedule.command('* * * * *', `task-${index}`, () => {});
	}

	expect(() => schedule.command('* * * * *', 'overflow', () => {})).toThrow(RangeError);

	const list = schedule.tasksList();

	expect(list).toHaveLength(4096);
	list.pop();
	expect(schedule.tasksList()).toHaveLength(4096);
});

test('an already-aborted admission signal admits nothing even when tasks are due', async () => {
	mock.restore();
	const { Schedule, runDueScheduledTasks } = await import('@getstrata/core/scheduler/schedule');

	let ran = false;

	const schedule = new Schedule().command('* * * * *', 'task', () => {
		ran = true;
	});

	expect(
		await runDueScheduledTasks(schedule, new Date(), { ...local, signal: AbortSignal.abort() }),
	).toBe(0);
	expect(ran).toBe(false);
});

test('missing settings and Redis without a lease store fail closed, even with nothing due', async () => {
	mock.restore();
	const { Schedule, runDueScheduledTasks } = await import('@getstrata/core/scheduler/schedule');

	let ran = false;

	const schedule = new Schedule().command('* * * * *', 'task', () => {
		ran = true;
	});

	// Each input class the runner rejects. It reads no environment to fill one in.
	const rejected: Array<[unknown, string]> = [
		[{ ...local, coordination: 'memory' }, 'Unsupported scheduler coordination.'],
		[{ namespace: local.namespace }, 'Unsupported scheduler coordination.'],
		[undefined, 'Unsupported scheduler coordination.'],
		[{ coordination: 'single-runner' }, 'Invalid scheduler namespace.'],
		[{ ...local, namespace: 42 }, 'Invalid scheduler namespace.'],
		[{ ...local, namespace: 'x'.repeat(513) }, 'Invalid scheduler namespace.'],
		[
			{ ...local, coordination: 'redis' },
			'Redis scheduler coordination requires a lease store (see createSchedulerLeaseStore).',
		],
	];

	for (const [options, message] of rejected) {
		await expect(runDueScheduledTasks(schedule, new Date(), options as never)).rejects.toThrow(
			message,
		);
		// Settings are checked before the due list, so an empty schedule fails the same way.
		await expect(
			runDueScheduledTasks(new Schedule(), new Date(), options as never),
		).rejects.toThrow(message);
	}

	expect(ran).toBe(false);
});

test('a failed task whose failure record also fails reports both errors', async () => {
	mock.restore();
	const { Schedule, runDueScheduledTasks } = await import('@getstrata/core/scheduler/schedule');

	const taskError = new Error('task failed');

	const releaseError = new Error('failure record failed');

	const store = {
		acquire: async () => true,
		renew: async () => true,
		complete: async () => true,
		fail: async () => {
			throw releaseError;
		},
		release: async () => {},
	};

	const schedule = new Schedule().command('* * * * *', 'task', () => {
		throw taskError;
	});

	const failure = await runDueScheduledTasks(schedule, new Date(), {
		...local,
		leaseStore: store,
	}).catch((error: unknown) => error);

	expect(failure).toBeInstanceOf(AggregateError);
	expect((failure as AggregateError).message).toBe('Scheduled tasks failed: task.');
	expect((failure as AggregateError).errors).toEqual([taskError, releaseError]);
});

test('successful renewals keep renewing until a long task completes', async () => {
	mock.restore();
	const { Schedule, runDueScheduledTasks } = await import('@getstrata/core/scheduler/schedule');

	let renewals = 0;

	let now = 0;

	jest.useFakeTimers();
	const clock = spyOn(performance, 'now').mockImplementation(() => now);

	try {
		const store = {
			acquire: async () => true,
			renew: async () => {
				renewals++;

				return true;
			},
			complete: async () => true,
			fail: async () => true,
			release: async () => {},
		};

		const schedule = new Schedule().command('* * * * *', 'long', async ({ signal }) => {
			// Work must remain owned beyond the original 100 ms lease, even on a busy host.
			for (let tick = 1; tick <= 25; tick++) {
				now += 5;
				jest.advanceTimersByTime(5);
				await Promise.resolve();
				await Promise.resolve();
				expect(renewals).toBe(tick);
				expect(signal.aborted).toBe(false);
			}
		});

		expect(
			await runDueScheduledTasks(schedule, new Date(), {
				...local,
				leaseStore: store,
				leaseMs: 100,
				renewalMs: 5,
			}),
		).toBe(1);
		jest.advanceTimersByTime(100);
		expect(renewals).toBe(25);
	} finally {
		clock.mockRestore();
		jest.useRealTimers();
	}
});
