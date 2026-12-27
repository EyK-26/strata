import { describe, expect, spyOn, test } from 'bun:test';

import { createScheduleRunCommand } from '#cli/schedule';
import { LifecycleCoordinator } from '#core/lifecycle/gracefulShutdown';
import { RedisSchedulerLeaseStore, Schedule, SchedulerRunError } from '#core/scheduler/schedule';

import { captureConsole } from './helpers';

const local = { scheduler: { coordination: 'single-runner', namespace: 'test:schedule' } } as const;

describe('scheduleRunCommand', () => {
	test('a stop that arrives while the schedule loads starts no task', async () => {
		let ran = false;

		const schedule = new Schedule().command('* * * * *', 'heartbeat', () => {
			ran = true;
		});

		const lifecycle = new LifecycleCoordinator();

		const output = captureConsole();

		let stopped: Promise<unknown> | undefined;

		try {
			await createScheduleRunCommand(
				() => {
					stopped = lifecycle.shutdown('SIGTERM');

					return schedule;
				},
				undefined,
				{ ...local, lifecycle },
			)();
			await stopped;
		} finally {
			output.restore();
		}

		expect(ran).toBe(false);
		expect(output.logs.filter((line) => line.startsWith('Running'))).toEqual([]);
	});

	test('prints a message when no tasks are due', async () => {
		const schedule = new Schedule();

		const output = captureConsole();

		try {
			await createScheduleRunCommand(() => schedule, undefined, local)();
		} finally {
			output.restore();
		}
		expect(output.logs).toEqual(['No scheduled tasks due.']);
	});

	test('runs due scheduled tasks', async () => {
		let ran = false;

		const schedule = new Schedule().command('* * * * *', 'heartbeat', async () => {
			ran = true;
		});

		const output = captureConsole();

		try {
			await createScheduleRunCommand(() => schedule, undefined, local)();
		} finally {
			output.restore();
		}
		expect(ran).toBe(true);
		expect(output.logs).toEqual(['Running scheduled task: heartbeat']);
	});

	test('prints only the tasks this run starts and names the failed ones', async () => {
		const started: string[] = [];

		const schedule = new Schedule()
			.command('* * * * *', 'heartbeat', () => {})
			.command('* * * * *', 'export', () => {
				throw new Error('export failed');
			});

		const command = createScheduleRunCommand(() => schedule, undefined, {
			scheduler: {
				...local.scheduler,
				onTaskStart: (task) => {
					started.push(task.name);
				},
			},
		});

		const output = captureConsole();

		let failure: unknown;

		try {
			failure = await command().catch((error: unknown) => error);
			// Another runner holds every due task, so nothing starts here.
			await createScheduleRunCommand(() => schedule, undefined, {
				scheduler: {
					coordination: 'redis',
					namespace: 'test:schedule',
					leaseStore: {
						acquire: async () => false,
						renew: async () => false,
						complete: async () => false,
						fail: async () => false,
						release: async () => {},
					},
				},
			})();
		} finally {
			output.restore();
		}

		expect(started).toEqual(['heartbeat', 'export']);
		expect(output.logs).toEqual([
			'Running scheduled task: heartbeat',
			'Running scheduled task: export',
			'No scheduled task started here: each due task already ran or is running elsewhere.',
		]);
		expect(failure).toBeInstanceOf(SchedulerRunError);
		expect((failure as Error).message).toBe('Scheduled tasks failed: export.');
	});

	test('Redis coordination opens a lease store from the settings and closes it after the run', async () => {
		const schedule = new Schedule().command('* * * * *', 'heartbeat', () => {});

		const redis = { coordination: 'redis', namespace: 'test:schedule' } as const;

		const acquire = spyOn(RedisSchedulerLeaseStore.prototype, 'acquire').mockResolvedValue(false);

		const close = spyOn(RedisSchedulerLeaseStore.prototype, 'close');

		const output = captureConsole();

		try {
			await createScheduleRunCommand(() => schedule, undefined, {
				scheduler: { ...redis, redisUrl: 'redis://127.0.0.1:1' },
			})();
			expect(acquire).toHaveBeenCalledTimes(1);
			expect(close).toHaveBeenCalledTimes(1);
			// Without a Redis URL nothing runs: there is no environment to fall back to.
			await expect(
				createScheduleRunCommand(() => schedule, undefined, { scheduler: redis })(),
			).rejects.toThrow('Redis scheduler coordination requires REDIS_URL.');
			expect(acquire).toHaveBeenCalledTimes(1);
		} finally {
			output.restore();
			acquire.mockRestore();
			close.mockRestore();
		}
	});
});

describe('scheduled app startup', () => {
	test('does not inspect or run tasks before boot resolves; rejected boot cleans up once', async () => {
		let inspected = 0;

		let ran = 0;

		let closed = 0;

		let release!: () => void;

		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});

		class OwnedSchedule extends Schedule {
			override dueTasks(now = new Date()) {
				inspected++;

				return super.dueTasks(now);
			}
		}

		const schedule = new OwnedSchedule().command('* * * * *', 'probe', async () => {
			ran++;
		});

		const running = createScheduleRunCommand(
			async () => {
				await gate;

				return schedule;
			},
			() => {
				closed++;
			},
			local,
		)();

		await Promise.resolve();
		expect(inspected).toBe(0);
		expect(ran).toBe(0);
		release();
		await running;
		expect(ran).toBe(1);
		expect(closed).toBe(1);
		await expect(
			createScheduleRunCommand(
				async () => {
					throw new Error('boot failed');
				},
				() => {
					closed++;
				},
				local,
			)(),
		).rejects.toThrow('boot failed');
		expect(ran).toBe(1);
		expect(closed).toBe(2);
	});
});

test('scheduler listing never claims jobs and an unavailable lease store is not reported as another runner', async () => {
	const output = captureConsole();

	const schedule = new Schedule().command('* * * * *', 'probe', () => {
		throw Error('must never start');
	});

	const store = new RedisSchedulerLeaseStore({ redisUrl: 'redis://localhost', namespace: 'probe' });

	const acquire = spyOn(store, 'acquire').mockRejectedValue(
		Object.assign(new Error('private-detail'), { code: 'ECONNREFUSED' }),
	);

	const options = {
		scheduler: { coordination: 'redis', namespace: 'probe', leaseStore: store },
	} as const;

	try {
		await createScheduleRunCommand(() => schedule, undefined, { ...options, listOnly: true })();
		expect(acquire).not.toHaveBeenCalled();
		await expect(createScheduleRunCommand(() => schedule, undefined, options)()).rejects.toThrow(
			SchedulerRunError,
		);
		expect(acquire).toHaveBeenCalledTimes(1);
	} finally {
		store.close();
		output.restore();
	}
	expect(output.logs).toHaveLength(1);
	expect(output.logs[0]).toMatch(/probe .* next \d{4}-/);
	const diagnostics = output.errors.join('');

	expect(diagnostics).toContain('lease coordination');
	expect(diagnostics).toContain('ECONNREFUSED');
	expect(diagnostics).not.toContain('private-detail');
});
