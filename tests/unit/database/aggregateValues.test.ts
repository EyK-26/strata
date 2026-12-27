import { expect, test } from 'bun:test';

import {
	numericAggregateValue,
	safeAggregateCount,
	scalarAggregateValue,
} from '../../../src/core/database/aggregateValues';

test('count decoding accepts only exact non-negative safe integers', () => {
	for (const value of [undefined, null, 0, '0', 0n]) {
		expect(safeAggregateCount(value)).toBe(0);
	}

	for (const value of [7, '7', 7n]) {
		expect(safeAggregateCount(value)).toBe(7);
	}

	expect(safeAggregateCount('9007199254740991')).toBe(Number.MAX_SAFE_INTEGER);
	for (const value of ['9007199254740992', 9007199254740992, 9007199254740992n, -1, -1n]) {
		expect(() => safeAggregateCount(value)).toThrow(RangeError);
	}

	for (const value of ['', '1.5', '-1', {}, true, 'Infinity']) {
		expect(() => safeAggregateCount(value)).toThrow(TypeError);
	}
});

test('numeric aggregates preserve decimal and large integer precision without native rounding', () => {
	for (const value of [null, undefined]) {
		expect(numericAggregateValue(value)).toBe(0);
	}

	for (const value of [7, '7', 7n]) {
		expect(numericAggregateValue(value)).toBe(7);
	}

	expect(numericAggregateValue(-1.5)).toBe(-1.5);
	for (const value of ['0.100000000000000001', '9007199254740993', '-9007199254740993', '1e1000']) {
		expect(numericAggregateValue(value)).toBe(value);
	}

	expect(numericAggregateValue(9007199254740993n)).toBe('9007199254740993');
	for (const value of [Infinity, NaN, 9007199254740992]) {
		expect(() => numericAggregateValue(value)).toThrow(RangeError);
	}

	for (const value of ['', 'not numeric', {}, true, new Date()]) {
		expect(() => numericAggregateValue(value)).toThrow(TypeError);
	}
});

test('scalar extrema preserve nonnumeric domains and empty aggregate behavior', () => {
	const date = new Date('2026-01-01T00:00:00Z');

	expect(scalarAggregateValue(date)).toBe(date);
	expect(scalarAggregateValue('001')).toBe('001');
	expect(scalarAggregateValue('label')).toBe('label');
	expect(scalarAggregateValue(7)).toBe(7);
	expect(scalarAggregateValue(null)).toBeNull();
	expect(scalarAggregateValue(undefined)).toBeNull();
});
