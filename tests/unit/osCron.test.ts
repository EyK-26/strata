import { describe, expect, test } from 'bun:test';

import { assertScheduleExpression, isScheduleExpressionDue } from '#core/scheduler/osCron';

describe('schedule expressions', () => {
	test('isScheduleExpressionDue uses the current minute window', () => {
		expect(isScheduleExpressionDue('0 2 * * *', new Date('2026-01-01T02:00:30Z'))).toBe(true);
		expect(isScheduleExpressionDue('0 2 * * *', new Date('2026-01-01T02:01:00Z'))).toBe(false);
		expect(isScheduleExpressionDue('@hourly', new Date('2026-01-01T13:00:00Z'))).toBe(true);
	});

	test('assertScheduleExpression rejects invalid cron', () => {
		expect(() => assertScheduleExpression('* * * * *')).not.toThrow();
		expect(() => assertScheduleExpression('0 2 * *')).toThrow(/Unsupported schedule expression/);
	});

	test('impossible calendar dates are never due and are rejected at registration', () => {
		expect(isScheduleExpressionDue('0 0 30 2 *', new Date('2026-02-28T00:00:00Z'))).toBe(false);
		expect(() => assertScheduleExpression('0 0 30 2 *')).toThrow(
			'Unsupported schedule expression "0 0 30 2 *".',
		);
	});
});
