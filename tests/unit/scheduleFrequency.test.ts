import { expect, test } from 'bun:test';

import { every, Schedule } from '#core/scheduler/schedule';

test('calendar helpers register ordinary schedules using local wall time', () => {
	const tasks = new Schedule();

	for (const [name, expression] of Object.entries({
		tick: every.minutes(15),
		hour: every.hourAt(15),
		day: every.dayAt('09:15'),
		weekdays: every.weekdayAt('09:15'),
		week: every.weekOn(1, '09:15'),
		month: every.monthOn(2, '09:15'),
	})) {
		tasks.command(expression, name, () => {});
	}

	const due = (day: number, hour: number, minute: number) =>
		tasks.dueOccurrences(new Date(2026, 1, day, hour, minute)).map(({ task }) => task.name);

	expect(due(2, 9, 15)).toEqual(['tick', 'hour', 'day', 'weekdays', 'week', 'month']);
	expect(due(1, 9, 15)).toEqual(['tick', 'hour', 'day']);
	expect(due(2, 10, 30)).toEqual(['tick']);
	expect(due(2, 10, 31)).toEqual([]);
});

test('rejects invalid days, non-uniform steps and noncanonical time strings', () => {
	for (const step of [0, 7, 60, 1.5]) {
		expect(() => every.minutes(step)).toThrow();
	}

	for (const time of ['00:60', '24:01', '3:00', '00:01 * *']) {
		expect(() => every.dayAt(time)).toThrow();
	}

	expect(() => every.weekOn(7, '00:00')).toThrow();
	expect(() => every.monthOn(0, '11:00')).toThrow();
	expect(() => every.hourAt(-1)).toThrow();
});
