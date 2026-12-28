import { describe, expect, setSystemTime, test } from 'bun:test';

import { createScheduleRunCommand } from '#cli/schedule';
import { LifecycleCoordinator } from '#core/lifecycle/gracefulShutdown';
import { Schedule, SchedulerRunError } from '#core/scheduler/schedule';

import { stubRuns } from '../../helpers/scheduledRuns';

import { captureConsole } from './helpers';

const booted = (schedule: Schedule, openScheduledRuns = () => stubRuns()) => ({
	schedule: () => schedule,
	openScheduledRuns,
});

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

					return booted(schedule);
				},
				undefined,
				{ lifecycle },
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
			await createScheduleRunCommand(() => booted(schedule))();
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
			await createScheduleRunCommand(() => booted(schedule))();
		} finally {
			output.restore();
		}
		expect(ran).toBe(true);
		expect(output.logs).toEqual(['Running scheduled task: heartbeat']);
	});

	test('prints only the tasks this run starts and names the failed ones', async () => {
		const schedule = new Schedule()
			.command('* * * * *', 'heartbeat', () => {})
			.command('* * * * *', 'export', () => {
				throw new Error('export failed');
			});

		const output = captureConsole();

		let failure: unknown;

		try {
			failure = await createScheduleRunCommand(() => booted(schedule))().catch(
				(error: unknown) => error,
			);
			// Another runner holds every due task, so nothing starts here.
			await createScheduleRunCommand(
				() => booted(schedule, () => stubRuns({ claim: async () => undefined })),
				undefined,
			)();
		} finally {
			output.restore();
		}

		expect(output.logs).toEqual([
			'Running scheduled task: heartbeat',
			'Running scheduled task: export',
			'No scheduled task started here: each due task already ran or is running elsewhere.',
		]);
		expect(failure).toBeInstanceOf(SchedulerRunError);
		expect((failure as Error).message).toBe('Scheduled tasks failed: export.');
	});

	test('the claim connection opens only for a run with something due, and closes after it', async () => {
		let opened = 0;

		let closed = 0;

		const openRuns = () => {
			opened++;

			return stubRuns({
				close: async () => {
					closed++;
				},
			});
		};

		const output = captureConsole();

		try {
			await createScheduleRunCommand(() => booted(new Schedule(), openRuns))();
			expect(opened).toBe(0);
			const failing = new Schedule().command('* * * * *', 'export', () => {
				throw new Error('export failed');
			});

			await expect(createScheduleRunCommand(() => booted(failing, openRuns))()).rejects.toThrow(
				SchedulerRunError,
			);
			expect([opened, closed]).toEqual([1, 1]);
		} finally {
			output.restore();
		}
	});
});

test('a host whose clock is ahead of the database runs nothing and claims nothing', async () => {
	let ran = 0;

	let claims = 0;

	let closed = 0;

	const schedule = new Schedule().command('* * * * *', 'probe', () => {
		ran++;
	});

	const behindTheHost = (ms: number) => () =>
		stubRuns({
			now: async () => new Date(Date.now() - ms),
			claim: async (task, due) => {
				claims++;

				return { task, occurrence: due[0] as number, token: 'stub' };
			},
			close: async () => {
				closed++;
			},
		});

	const output = captureConsole();

	try {
		await expect(
			createScheduleRunCommand(() => booted(schedule, behindTheHost(120_000)))(),
		).rejects.toThrow(
			/This host's clock is 120 s ahead of the database's\. No scheduled task ran\./,
		);
		expect([ran, claims, closed]).toEqual([0, 0, 1]);
		await createScheduleRunCommand(() => booted(schedule, behindTheHost(30_000)))();
		expect([ran, claims, closed]).toEqual([1, 1, 2]);
	} finally {
		output.restore();
	}
});

test('schedule:list names the minute that schedule:run takes next, also across a clock change', async () => {
	const zone = process.env.TZ;

	const expressions = [
		'* * * * *',
		'*/7 * * * *',
		'*/20 3 * * *',
		'0 * * * *',
		'30 1 * * *',
		'0 2 * * *',
		'30 2 * * *',
		'59 2 * * *',
		'0,30 2 * * *',
		'30 2,3 * * *',
		'0 3 * * *',
		'0 */2 * * *',
		'30 9-17 * * 1-5',
		'0 0 * * 0',
		'15 2 14 * *',
		'0 0 1 * *',
		'@hourly',
		'@daily',
		'@weekly',
		'@monthly',
	];

	const schedule = new Schedule();

	for (const expression of expressions) {
		schedule.command(expression, expression, () => {});
	}

	try {
		process.env.TZ = 'America/New_York';

		// Before, inside and after the hours that the clock skips and repeats.
		for (const at of ['2027-03-14T06:59:30Z', '2027-03-14T07:00:30Z', '2027-11-07T05:30:30Z']) {
			setSystemTime(new Date(at));
			const output = captureConsole();

			try {
				await createScheduleRunCommand(() => booted(schedule), undefined, {
					listOnly: true,
					json: true,
				})();
			} finally {
				output.restore();
			}

			const listing: { next: string }[] = JSON.parse(output.logs.join(''));

			expect(listing).toHaveLength(expressions.length);

			for (const [index, expression] of expressions.entries()) {
				const listed = Date.parse(listing[index]?.next ?? '');

				const alone = new Schedule().command(expression, expression, () => {});

				const due = (time: number) => alone.dueOccurrences(new Date(time)).length > 0;

				let first = Math.floor(Date.parse(at) / 60_000) * 60_000 + 60_000;

				while (first < listed && !due(first)) {
					first += 60_000;
				}

				expect({ at, expression, first, due: due(first) }).toEqual({
					at,
					expression,
					first: listed,
					due: true,
				});
			}
		}
	} finally {
		setSystemTime();

		if (zone === undefined) {
			delete process.env.TZ;
		} else {
			process.env.TZ = zone;
		}
	}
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
			override dueOccurrences(now: Date) {
				inspected++;

				return super.dueOccurrences(now);
			}
		}

		const schedule = new OwnedSchedule().command('* * * * *', 'probe', async () => {
			ran++;
		});

		const running = createScheduleRunCommand(
			async () => {
				await gate;

				return booted(schedule);
			},
			() => {
				closed++;
			},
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
			)(),
		).rejects.toThrow('boot failed');
		expect(ran).toBe(1);
		expect(closed).toBe(2);
	});

	test.each([false, true])(
		'a schedule() that fails after the boot still closes what the boot opened (list: %p)',
		async (listOnly) => {
			let closed = 0;

			await expect(
				createScheduleRunCommand(
					() => ({
						schedule: () => Promise.reject(new Error('schedule failed')),
						openScheduledRuns: () => stubRuns(),
					}),
					() => {
						closed++;
					},
					{ listOnly },
				)(),
			).rejects.toThrow('schedule failed');
			expect(closed).toBe(1);
		},
	);
});

test('scheduler listing never claims jobs and an unreachable claim table is not reported as another runner', async () => {
	const output = captureConsole();

	const schedule = new Schedule().command('* * * * *', 'probe', () => {
		throw Error('must never start');
	});

	let claims = 0;

	const openRuns = () =>
		stubRuns({
			claim: async () => {
				claims++;

				throw Object.assign(new Error('private-detail'), { code: 'ECONNREFUSED' });
			},
		});

	try {
		await createScheduleRunCommand(() => booted(schedule, openRuns), undefined, {
			listOnly: true,
		})();
		expect(claims).toBe(0);
		await expect(createScheduleRunCommand(() => booted(schedule, openRuns))()).rejects.toThrow(
			SchedulerRunError,
		);
		expect(claims).toBe(1);
	} finally {
		output.restore();
	}
	expect(output.logs).toHaveLength(1);
	expect(output.logs[0]).toMatch(/probe\s+\* \* \* \* \*\s+\d{4}-/);
	const diagnostics = output.errors.join('');

	expect(diagnostics).toContain('lease coordination');
	expect(diagnostics).toContain('ECONNREFUSED');
	expect(diagnostics).not.toContain('private-detail');
});
