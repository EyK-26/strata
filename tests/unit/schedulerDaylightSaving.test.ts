import { afterEach, describe, expect, test } from 'bun:test';

import { assertScheduleExpression, isScheduleExpressionDue } from '#core/scheduler/osCron';
import { Schedule } from '#core/scheduler/schedule';

/**
 * The scheduler reads the wall clock of the process time zone, as Bun.cron does. A fixed time
 * runs once when daylight saving skips or repeats it, a skipped one as much later as the clock
 * jumped.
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
	test('a fixed-time task in the skipped hour runs once, an hour later', () => {
		inZone('America/New_York');

		const window = ['2027-03-14T04:00:00Z', '2027-03-15T04:00:00Z'] as const;

		expect(dueMinutes('30 2 * * *', ...window)).toEqual(['2027-03-14T07:30']);
		expect(dueMinutes('0 2 * * *', ...window)).toEqual(['2027-03-14T07:00']);
		expect(dueMinutes('59 2 * * *', ...window)).toEqual(['2027-03-14T07:59']);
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
			// 02:00 is skipped, so it is due at 03:00.
			'2027-03-14T07:00',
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

	test('an hourly interval runs in both passes of the repeated hour', () => {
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

	test('an interval within named hours runs one pass of the repeated hour', () => {
		inZone('America/New_York');

		expect(dueMinutes('*/20 1 * * *', '2027-11-07T04:00:00Z', '2027-11-07T08:00:00Z')).toEqual([
			'2027-11-07T05:00',
			'2027-11-07T05:20',
			'2027-11-07T05:40',
		]);
	});

	test('a run finds a fixed-time task due once per day on both transition days', () => {
		inZone('America/New_York');

		const runs: Record<string, string[]> = { skipped: [], repeated: [], hourly: [] };

		const schedule = new Schedule()
			.command('30 2 * * *', 'skipped', () => {})
			.command('30 1 * * *', 'repeated', () => {})
			.command('45 * * * *', 'hourly', () => {});

		for (const [from, to] of [
			['2027-03-14T05:00:00Z', '2027-03-14T09:00:00Z'],
			['2027-11-07T04:00:00Z', '2027-11-07T08:00:00Z'],
		] as const) {
			for (let instant = Date.parse(from); instant < Date.parse(to); instant += 60_000) {
				for (const { task, occurrences } of schedule.dueOccurrences(new Date(instant + 15_000))) {
					runs[task.name]?.push(...occurrences.map((minute) => new Date(minute).toISOString()));
				}
			}
		}

		expect(runs).toEqual({
			// Once a day on each change-over day: the skipped 02:30 at 03:30 EDT, the
			// repeated 01:30 only in its first (EDT) pass.
			skipped: ['2027-03-14T07:30:00.000Z', '2027-11-07T07:30:00.000Z'],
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
			'2027-10-02T15:45',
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

describe('on both change-over days', () => {
	/** Each window covers one day of the zone on which its clock changes. */
	const days = [
		['America/New_York', '2027-03-14T05:00:00Z', '2027-03-15T04:00:00Z'],
		['America/New_York', '2027-11-07T04:00:00Z', '2027-11-08T05:00:00Z'],
		['Europe/Sofia', '2027-03-27T22:00:00Z', '2027-03-28T21:00:00Z'],
		['Europe/Sofia', '2027-10-30T21:00:00Z', '2027-10-31T22:00:00Z'],
		['Australia/Lord_Howe', '2027-10-02T13:30:00Z', '2027-10-03T13:00:00Z'],
		['Australia/Lord_Howe', '2027-04-03T13:00:00Z', '2027-04-04T13:30:00Z'],
	] as const;

	test('every fixed time of the day runs exactly once', () => {
		for (const [zone, from, to] of days) {
			inZone(zone);

			for (const time of ['0 1', '30 1', '45 1', '0 2', '15 2', '30 2', '59 2', '0 3', '30 3']) {
				const due = dueMinutes(`${time} * * *`, from, to);

				expect({ zone, from, time, runs: due.length }).toEqual({ zone, from, time, runs: 1 });
			}
		}
	});
});

describe('expressions', () => {
	test('refuses what is not a cron expression, at registration', () => {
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
			'*/+2 * * * *',
			'0 0 -1 * *',
			'0 -0 * * *',
			'0 0 * * -0',
			'0 0 1,-0 * *',
			'1_0 * * * *',
			'0 0 1_5 * *',
			'5-1_0 * * * *',
			'0 0 * * tues',
			'0 0 * foo *',
		]) {
			expect(() => assertScheduleExpression(expression)).toThrow(
				`Unsupported schedule expression "${expression}".`,
			);
		}
	});

	test('an invalid date is never due', () => {
		expect(isScheduleExpressionDue('* * * * *', new Date(Number.NaN))).toBe(false);
	});
});
