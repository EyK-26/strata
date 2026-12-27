import type { NumericAggregateValue, ScalarAggregateValue } from './types';

/** Counts are consumed by pagination/arithmetic, so an imprecise count must fail explicitly. */
export function safeAggregateCount(value: unknown): number {
	if (value === null || value === undefined) {
		return 0;
	}

	if (
		typeof value !== 'number' &&
		typeof value !== 'bigint' &&
		!(typeof value === 'string' && /^\d+$/.test(value))
	) {
		throw new TypeError('Aggregate count must be a non-negative integer.');
	}

	const count = Number(value);

	if (!Number.isSafeInteger(count) || count < 0) {
		throw new RangeError('Aggregate count exceeds the safe integer range.');
	}

	return count;
}

/** Decimal text and large integers retain the exact representation PostgreSQL returned. */
export function numericAggregateValue(value: unknown): NumericAggregateValue {
	if (value === null || value === undefined) {
		return 0;
	}

	if (typeof value === 'number') {
		if (!Number.isFinite(value) || (Number.isInteger(value) && !Number.isSafeInteger(value))) {
			throw new RangeError('Numeric aggregate cannot be represented safely.');
		}

		return value;
	}

	if (typeof value === 'bigint') {
		const number = Number(value);

		return Number.isSafeInteger(number) ? number : value.toString();
	}

	if (typeof value === 'string') {
		if (/^[+-]?\d+$/.test(value)) {
			const number = Number(value);

			return Number.isSafeInteger(number) ? number : value;
		}

		if (/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(value)) {
			return value;
		}
	}

	throw new TypeError('Numeric aggregate must contain a numeric value.');
}

/** MIN/MAX can also select text and timestamps; never reinterpret those as numeric columns. */
export function scalarAggregateValue(value: unknown): ScalarAggregateValue | null {
	if (value === null || value === undefined) {
		return null;
	}

	if (typeof value === 'string' || value instanceof Date) {
		return value;
	}

	return numericAggregateValue(value);
}
