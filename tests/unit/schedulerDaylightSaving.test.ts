import { afterEach, describe, expect, test } from 'bun:test';

import {
	compileCronExpression,
	localWallClock,
	matchesWallClock,
} from '@getstrata/core/scheduler/cronMatch';
import {
	assertScheduleExpression,
	isScheduleExpressionDue,
} from '@getstrata/core/scheduler/osCron';
import { runDueScheduledTasks, Schedule } from '@getstrata/core/scheduler/schedule';

/**
 * The scheduler reads the wall clock of the process time zone, as Bun.cron does. Fixed-time
 * tasks run once when daylight saving time skips or repeats their wall-clock time; interval
 * tasks (minute or hour field starting with `*`) follow real time.
 */
const originalZone = process.env.TZ;

function inZone(zone: string): void {
	process.env.TZ = zone;
}

afterEach(() => {
	if (originalZone === undefined) {
		delete process.env.TZ;
	} else {
		process.env.TZ = originalZone;
	}
});

/** The UTC minutes in [from, to) in which the expression is due. */
function dueMinutes(expression: string, from: string, to: string): string[] {
	const due: string[] = [];

	for (let instant = Date.parse(from); instant < Date.parse(to); instant += 60_000) {
		if (isScheduleExpressionDue(expression, new Date(instant + 30_000))) {
			due.push(new Date(instant).toISOString().slice(0, 16));
		}
	}

	return due;
}

describe('daylight saving time in America/New_York', () => {
	// 2027-03-14 02:00 EST jumps to 03:00 EDT (07:00Z); 2027-11-07 02:00 EDT goes back to
	// 01:00 EST (06:00Z), so 01:00-01:59 happens twice.
	test('a fixed-time task in the skipped hour runs once, at the first minute after the jump', () => {
		inZone('America/New_York');

		const window = ['2027-03-14T04:00:00Z', '2027-03-15T04:00:00Z'] as const;

		expect(dueMinutes('30 2 * * *', ...window)).toEqual(['2027-03-14T07:00']);
		expect(dueMinutes('0 2 * * *', ...window)).toEqual(['2027-03-14T07:00']);
		expect(dueMinutes('59 2 * * *', ...window)).toEqual(['2027-03-14T07:00']);
		expect(dueMinutes('0,30 2 * * *', ...window)).toEqual(['2027-03-14T07:00']);
		expect(dueMinutes('0 3 * * *', ...window)).toEqual(['2027-03-14T07:00']);
		expect(dueMinutes('30 3 * * *', ...window)).toEqual(['2027-03-14T07:30']);
		expect(dueMinutes('30 1 * * *', ...window)).toEqual(['2027-03-14T06:30']);
		// Another day's skipped time does not run.
		expect(dueMinutes('30 2 13 * *', ...window)).toEqual([]);
		// The next day is ordinary.
		expect(dueMinutes('30 2 * * *', '2027-03-15T04:00:00Z', '2027-03-16T04:00:00Z')).toEqual([
			'2027-03-15T06:30',
		]);
	});

	test('an interval task follows real time across the jump', () => {
		inZone('America/New_York');

		expect(dueMinutes('30 * * * *', '2027-03-14T05:00:00Z', '2027-03-14T09:00:00Z')).toEqual([
			'2027-03-14T05:30',
			'2027-03-14T06:30',
			'2027-03-14T07:30',
			'2027-03-14T08:30',
		]);
		expect(dueMinutes('*/20 * * * *', '2027-03-14T06:30:00Z', '2027-03-14T07:30:00Z')).toEqual([
			'2027-03-14T06:40',
			'2027-03-14T07:00',
			'2027-03-14T07:20',
		]);
		expect(dueMinutes('0 */2 * * *', '2027-03-14T05:00:00Z', '2027-03-14T10:00:00Z')).toEqual([
			'2027-03-14T05:00',
			'2027-03-14T08:00',
		]);
	});

	test('a fixed-time task in the repeated hour runs once, the first time', () => {
		inZone('America/New_York');

		const window = ['2027-11-07T04:00:00Z', '2027-11-08T05:00:00Z'] as const;

		expect(dueMinutes('30 1 * * *', ...window)).toEqual(['2027-11-07T05:30']);
		expect(dueMinutes('0 1 * * *', ...window)).toEqual(['2027-11-07T05:00']);
		expect(dueMinutes('59 1 * * *', ...window)).toEqual(['2027-11-07T05:59']);
		expect(dueMinutes('0 2 * * *', ...window)).toEqual(['2027-11-07T07:00']);
		expect(dueMinutes('30 0 * * *', ...window)).toEqual(['2027-11-07T04:30']);
		expect(dueMinutes('@daily', ...window)).toEqual(['2027-11-07T04:00']);
	});

	test('an interval task runs in both passes of the repeated hour', () => {
		inZone('America/New_York');

		expect(dueMinutes('30 * * * *', '2027-11-07T04:00:00Z', '2027-11-07T08:00:00Z')).toEqual([
			'2027-11-07T04:30',
			'2027-11-07T05:30',
			'2027-11-07T06:30',
			'2027-11-07T07:30',
		]);
		expect(dueMinutes('@hourly', '2027-11-07T04:00:00Z', '2027-11-07T08:00:00Z')).toEqual([
			'2027-11-07T04:00',
			'2027-11-07T05:00',
			'2027-11-07T06:00',
			'2027-11-07T07:00',
		]);
	});

	test('the runner runs a fixed-time task once per day on both transition days', async () => {
		inZone('America/New_York');

		const runs: Record<string, string[]> = { skipped: [], repeated: [], hourly: [] };

		const schedule = new Schedule()
			.command('30 2 * * *', 'skipped', ({ scheduledAt }) => {
				runs.skipped?.push(scheduledAt.toISOString());
			})
			.command('30 1 * * *', 'repeated', ({ scheduledAt }) => {
				runs.repeated?.push(scheduledAt.toISOString());
			})
			.command('45 * * * *', 'hourly', ({ scheduledAt }) => {
				runs.hourly?.push(scheduledAt.toISOString());
			});

		for (const [from, to] of [
			['2027-03-14T05:00:00Z', '2027-03-14T09:00:00Z'],
			['2027-11-07T04:00:00Z', '2027-11-07T08:00:00Z'],
		] as const) {
			for (let instant = Date.parse(from); instant < Date.parse(to); instant += 60_000) {
				await runDueScheduledTasks(schedule, new Date(instant + 15_000), {
					coordination: 'single-runner',
					namespace: 'test:schedule',
				});
			}
		}

		expect(runs).toEqual({
			// Once a day on each transition day: the skipped 02:30 at 03:00 EDT, the
			// repeated 01:30 only in its first (EDT) pass.
			skipped: ['2027-03-14T07:00:00.000Z', '2027-11-07T07:30:00.000Z'],
			repeated: ['2027-03-14T06:30:00.000Z', '2027-11-07T05:30:00.000Z'],
			hourly: [
				'2027-03-14T05:45:00.000Z',
				'2027-03-14T06:45:00.000Z',
				'2027-03-14T07:45:00.000Z',
				'2027-03-14T08:45:00.000Z',
				'2027-11-07T04:45:00.000Z',
				'2027-11-07T05:45:00.000Z',
				'2027-11-07T06:45:00.000Z',
				'2027-11-07T07:45:00.000Z',
			],
		});
	});
});

describe('daylight saving time with a 30-minute shift (Australia/Lord_Howe)', () => {
	test('skipped and repeated half hours run fixed-time tasks once', () => {
		inZone('Australia/Lord_Howe');

		// 2027-10-03 02:00 (+10:30) jumps to 02:30 (+11) at 15:30Z the day before.
		expect(dueMinutes('15 2 * * *', '2027-10-02T13:00:00Z', '2027-10-03T13:00:00Z')).toEqual([
			'2027-10-02T15:30',
		]);
		// 2027-04-04 02:00 (+11) goes back to 01:30 (+10:30) at 15:00Z the day before.
		expect(dueMinutes('45 1 * * *', '2027-04-03T13:00:00Z', '2027-04-04T13:00:00Z')).toEqual([
			'2027-04-03T14:45',
		]);
		expect(dueMinutes('*/30 * * * *', '2027-04-03T14:30:00Z', '2027-04-03T16:00:00Z')).toEqual([
			'2027-04-03T14:30',
			'2027-04-03T15:00',
			'2027-04-03T15:30',
		]);
	});
});

describe('cron matching', () => {
	const expressions = [
		'* * * * *',
		'*/7 * * * *',
		'5/15 * * * *',
		'1,2-4,10-20/5 * * * *',
		'0 0-23/6 * * *',
		'30 9-17 * * 1-5',
		'0 0 * * 1',
		'0 0 1 * *',
		'0 0 */2 * 1',
		'0 0 1-31 * 1',
		'0 0 1 * */1',
		'0 0 2 * mon',
		'0 12 * JANUARY-march *',
		'0 0 * * MONDAY-friday',
		'0 0 * * 0,7',
		'0 0 * * 7/1',
		'0 0 * * */2',
		'0 0 * * mon-fri/2',
		'0 0 1/10 * *',
		'0 0 * 2/3 *',
		'0 0 01 * *',
		' 15  3 * * * ',
		'@yearly',
		'@annually',
		'@monthly',
		'@weekly',
		'@daily',
		'@midnight',
		'@HOURLY',
	];

	test('matches the minutes Bun.cron fires on', () => {
		inZone('UTC');

		const from = Date.parse('2027-01-01T00:00:00Z');

		const to = Date.parse('2027-03-01T00:00:00Z');

		for (const expression of expressions) {
			const matcher = compileCronExpression(expression);

			const bun: number[] = [];

			for (
				let next = Bun.cron.parse(expression, new Date(from - 1));
				next && next.getTime() < to;
				next = Bun.cron.parse(expression, next)
			) {
				bun.push(next.getTime());
			}

			const ours: number[] = [];

			for (let instant = from; instant < to; instant += 60_000) {
				if (matchesWallClock(matcher, localWallClock(instant))) {
					ours.push(instant);
				}
			}

			expect({ expression, due: ours }).toEqual({ expression, due: bun });
		}

		expect(compileCronExpression('@yearly')).toMatchObject({ fixedTime: true });
		expect(compileCronExpression('@hourly')).toMatchObject({ fixedTime: false });
		expect(compileCronExpression('0 */2 * * *')).toMatchObject({ fixedTime: false });
	});

	test('refuses syntax it cannot match, at registration', () => {
		for (const expression of [
			'0 0 * *',
			'0 0 1 * * 1',
			'0 0 ,1 * *',
			'0 0 1/2/3 * *',
			'0 0 */x * *',
			'0 0 */0 * *',
			'0 0 1-2-3 * *',
			'0 0 3-1 * *',
			'60 * * * *',
			'0 0 +1 * *',
			'0 0 * * tues',
			'0 0 * foo *',
		]) {
			expect(() => compileCronExpression(expression)).toThrow('Unsupported cron expression.');
			expect(() => assertScheduleExpression(expression)).toThrow(
				`Unsupported schedule expression "${expression}".`,
			);
		}
	});

	test('an invalid date is never due', () => {
		expect(isScheduleExpressionDue('* * * * *', new Date(Number.NaN))).toBe(false);
	});
});
