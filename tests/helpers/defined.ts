import assert from 'node:assert/strict';

/**
 * Assert that a test value is present and return it narrowed to `NonNullable<T>`.
 * Use instead of a non-null assertion so a missing value fails with a clear message.
 */
export function defined<T>(value: T, message = 'Expected a value'): NonNullable<T> {
	assert.ok(value !== undefined && value !== null, message);

	return value;
}
