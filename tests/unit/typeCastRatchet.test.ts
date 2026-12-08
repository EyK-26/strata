import { describe, expect, test } from 'bun:test';

import { checkDoubleCastRatchet, countDoubleCasts } from '../../scripts/check-type-casts.ts';

describe('double cast ratchet', () => {
	test('counts every `as unknown as`, including line-broken ones', () => {
		expect(countDoubleCasts('const a = b as unknown as C;\nconst d = e as\n\tunknown as F;')).toBe(
			2,
		);
		expect(countDoubleCasts('const a = b as Unknown as C; const c = d as unknownValue as E;')).toBe(
			0,
		);
	});

	test('passes only when the count equals the limit', () => {
		expect(checkDoubleCastRatchet(3, 3)).toEqual([]);
		expect(checkDoubleCastRatchet(4, 3)[0]).toContain(
			'Found 4 `as unknown as` casts in src (limit 3)',
		);
		expect(checkDoubleCastRatchet(2, 3)[0]).toContain(
			'Lower DOUBLE_CAST_LIMIT in scripts/check-type-casts.ts to 2.',
		);
	});
});
