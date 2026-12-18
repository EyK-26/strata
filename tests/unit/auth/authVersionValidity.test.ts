import { expect, test } from 'bun:test';

import { isValidAuthVersion, matchesAuthVersion } from '@getstrata/core/auth/accountState';

test('credential epochs must be non-negative safe integers', () => {
	for (const valid of [0, 1, Number.MAX_SAFE_INTEGER]) {
		expect(isValidAuthVersion(valid)).toBe(true);
	}

	for (const invalid of [-1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1, '1', null, undefined]) {
		expect(isValidAuthVersion(invalid)).toBe(false);
	}

	expect(matchesAuthVersion(2, 2)).toBe(true);
	expect(matchesAuthVersion(1, 2)).toBe(false);
	expect(matchesAuthVersion(undefined, undefined)).toBe(false);
	expect(matchesAuthVersion(2, undefined)).toBe(false);
	expect(matchesAuthVersion(-1, -1)).toBe(false);
});
