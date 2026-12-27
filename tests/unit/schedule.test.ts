import { describe, expect, jest, mock, spyOn, test } from 'bun:test';

import { stubRuns } from '../helpers/scheduledRuns';

const local = { runs: stubRuns() };

describe('Schedule', () => {
	test('returns every-minute tasks', async () => {
		mock.restore();

		const { Schedule } = await import('#core/scheduler/schedule');

		const schedule = new Schedule();

		schedule.command('* * * * *', 'heartbeat', () => undefined);

		expect(schedule.dueOccurrences(new Date('2026-01-01T12:34:00Z'))).toHaveLength(1);
	});

	test('runs */N minute tasks and rejects unsupported cron', async () => {
		mock.restore();

		const { Schedule } = await import('#core/scheduler/schedule');

		const schedule = new Schedule();

		schedule.command('*/5 * * * *', 'every-five', () => undefined);

		expect(schedule.dueOccurrences(new Date('2026-01-01T12:00:00Z'))).toHaveLength(1);
		expect(schedule.dueOccurrences(new Date('2026-01-01T12:01:00Z'))).toHaveLength(0);
		expect(() => schedule.command('0 2 * *', 'broken', () => undefined)).toThrow(
			/Unsupported schedule expression/,
		);
	});

	test('uses Bun.cron.parse for hourly and daily expressions', async () => {
		mock.restore();

		const { Schedule, runDueScheduledTasks } = await import('#core/scheduler/schedule');

		const schedule = new Schedule();

		const midHour = mock(() => undefined);

		schedule.command('15 3 * * *', 'mid-hour', midHour);
		schedule.command('@hourly', 'hourly', () => undefined);

		expect(
			schedule.dueOccurrences(new Date('2026-01-01T03:15:00Z')).map(({ task }) => task.name),
		).toEqual(['mid-hour']);
		expect(
			schedule.dueOccurrences(new Date('2026-01-01T13:00:00Z')).map(({ task }) => task.name),
		).toEqual(['hourly']);
		expect(schedule.dueOccurrences(new Date('2026-01-01T12:34:00Z'))).toHaveLength(0);

		expect(await runDueScheduledTasks(schedule, new Date('2026-01-01T03:15:00Z'), local)).toBe(1);
		expect(midHour).toHaveBeenCalledTimes(1);
	});
});

test('scheduler stop finishes the active task without admitting another due task', async () => {
	mock.restore();
	const { Schedule, runDueScheduledTasks } = await import('#core/scheduler/schedule');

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

test('each due task gets its own occurrence identity and the minute it was scheduled for', async () => {
	mock.restore();
	const { Schedule, runDueScheduledTasks } = await import('#core/scheduler/schedule');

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

	expect(await runDueScheduledTasks(schedule, new Date(), local)).toBe(2);
	expect(new Set(ids).size).toBe(2);
	expect(() => schedule.command('* * * * *', 'one', () => {})).toThrow('unique');
	expect(() => schedule.command('* * * * *', '   ', () => {})).toThrow('nonempty');
	expect(() => schedule.command('* * * * *', 'x'.repeat(201), () => {})).toThrow();
});

test('lease loss aborts the handler and cannot count its side effect as completed', async () => {
	mock.restore();
	const { Schedule, runDueScheduledTasks, SchedulerLeaseLostError } =
		await import('#core/scheduler/schedule');

	const runs = stubRuns({ renew: async () => false, finish: async () => false });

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
		runs,
		leaseMs: 100,
	}).catch((error: unknown) => error);

	expect(failure).toBeInstanceOf(AggregateError);
	expect((failure as AggregateError).errors).toHaveLength(1);
	expect((failure as AggregateError).errors[0]).toBeInstanceOf(SchedulerLeaseLostError);
});

test('admission shutdown during a delayed claim releases it without invoking the task', async () => {
	mock.restore();
	const { Schedule, runDueScheduledTasks } = await import('#core/scheduler/schedule');

	const admission = new AbortController();

	let ran = false;

	let released = false;

	const runs = stubRuns({
		claim: async (task, due) => {
			admission.abort();

			return { task, occurrence: due[0] as number, token: 'stub' };
		},
		finish: async () => {
			throw new Error('An occurrence that never started is not finished.');
		},
		release: async () => {
			released = true;
		},
	});

	expect(
		await runDueScheduledTasks(
			new Schedule().command('* * * * *', 'task', () => {
				ran = true;
			}),
			new Date(),
			{ runs, signal: admission.signal },
		),
	).toBe(0);
	expect(ran).toBe(false);
	expect(released).toBe(true);
});

test('a failed claim runs nothing, and an invalid date or lease is refused even with nothing due', async () => {
	mock.restore();
	const { Schedule, runDueScheduledTasks } = await import('#core/scheduler/schedule');

	let ran = false;

	const schedule = new Schedule().command('* * * * *', 'task', () => {
		ran = true;
	});

	const unreachable = stubRuns({
		claim: async () => {
			throw new Error('unreachable');
		},
	});

	await expect(runDueScheduledTasks(schedule, new Date(), { runs: unreachable })).rejects.toThrow(
		'Scheduled tasks failed: task.',
	);
	expect(ran).toBe(false);

	for (const empty of [schedule, new Schedule()]) {
		await expect(runDueScheduledTasks(empty, new Date(NaN), local)).rejects.toThrow('date');
		await expect(
			runDueScheduledTasks(empty, new Date(), { ...local, leaseMs: 99 }),
		).rejects.toThrow('leaseMs');
	}

	expect(() => schedule.command('* * * * *', 'huge', () => {}, { catchUpMinutes: 61 })).toThrow(
		'catchUpMinutes',
	);
});

test('a JavaScript task handler that is no function is refused', async () => {
	mock.restore();
	const { Schedule } = await import('#core/scheduler/schedule');

	const schedule = new Schedule();

	expect(() => schedule.command('* * * * *', 'invalid', null as never)).toThrow('handler');
});

test('a schedule caps its task count and exposes a defensive task list copy', async () => {
	mock.restore();
	const { Schedule } = await import('#core/scheduler/schedule');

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
	const { Schedule, runDueScheduledTasks } = await import('#core/scheduler/schedule');

	let ran = false;

	const schedule = new Schedule().command('* * * * *', 'task', () => {
		ran = true;
	});

	expect(
		await runDueScheduledTasks(schedule, new Date(), { ...local, signal: AbortSignal.abort() }),
	).toBe(0);
	expect(ran).toBe(false);
});

test('a failed task whose failure record also fails reports both errors', async () => {
	mock.restore();
	const { Schedule, runDueScheduledTasks } = await import('#core/scheduler/schedule');

	const taskError = new Error('task failed');

	const releaseError = new Error('failure record failed');

	const runs = stubRuns({
		finish: async () => {
			throw releaseError;
		},
	});

	const schedule = new Schedule().command('* * * * *', 'task', () => {
		throw taskError;
	});

	const failure = await runDueScheduledTasks(schedule, new Date(), { runs }).catch(
		(error: unknown) => error,
	);

	expect(failure).toBeInstanceOf(AggregateError);
	expect((failure as AggregateError).message).toBe('Scheduled tasks failed: task.');
	expect((failure as AggregateError).errors).toEqual([taskError, releaseError]);
});

test('successful renewals keep renewing until a long task completes', async () => {
	mock.restore();
	const { Schedule, runDueScheduledTasks } = await import('#core/scheduler/schedule');

	let renewals = 0;

	let now = 0;

	jest.useFakeTimers();
	const clock = spyOn(performance, 'now').mockImplementation(() => now);

	try {
		const runs = stubRuns({
			renew: async () => {
				renewals++;

				return true;
			},
		});

		const schedule = new Schedule().command('* * * * *', 'long', async ({ signal }) => {
			// Work must remain owned beyond the original 100 ms lease, even on a busy host.
			for (let tick = 1; tick <= 5; tick++) {
				now += 33;
				jest.advanceTimersByTime(33);
				await Promise.resolve();
				await Promise.resolve();
				expect(renewals).toBe(tick);
				expect(signal.aborted).toBe(false);
			}
		});

		expect(await runDueScheduledTasks(schedule, new Date(), { runs, leaseMs: 100 })).toBe(1);
		jest.advanceTimersByTime(100);
		expect(renewals).toBe(5);
	} finally {
		clock.mockRestore();
		jest.useRealTimers();
	}
});
