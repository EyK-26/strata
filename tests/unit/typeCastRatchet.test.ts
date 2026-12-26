import { describe, expect, test } from 'bun:test';

import {
	checkDoubleCastRatchet,
	checkSingleCastRatchet,
	countCastAssertions,
	countSingleCasts,
} from '../../scripts/check-type-casts.ts';

describe('double cast ratchet', () => {
	test('counts every `as unknown as`, including line-broken ones', () => {
		const count = (source: string) => countCastAssertions(source, 'src/example.ts').double;

		expect(count('const a = b as unknown as C;\nconst d = e as\n\tunknown as F;')).toBe(2);
		expect(count('const a = b as Unknown as C; const c = d as unknownValue as E;')).toBe(0);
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

describe('single-step cast ratchet', () => {
	test('counts `as T` and `<T>value`, but not `as const`, double casts, comments or strings', () => {
		expect(
			countSingleCasts(
				[
					'const a = b as T;',
					'const c = <U>d;',
					'const e = f as unknown;',
					'const g = h as const;',
					'const i = j as unknown as K;',
					"import { l as m } from 'n';",
					'// o as P',
					"const q = 'r as S';",
				].join('\n'),
			),
		).toBe(3);
	});

	test('counts casts nested inside other expressions', () => {
		expect(countSingleCasts('call((a as B).c, [d as E], { f: g as H });')).toBe(3);
	});

	test('passes only when the count equals the limit', () => {
		expect(checkSingleCastRatchet(5, 5)).toEqual([]);
		expect(checkSingleCastRatchet(6, 5)[0]).toContain('Found 6 single-step casts in src (limit 5)');
		expect(checkSingleCastRatchet(4, 5)[0]).toContain(
			'Lower SINGLE_CAST_LIMIT in scripts/check-type-casts.ts to 4.',
		);
	});
});

test('published package counts ignore double-cast text in comments and generated templates', () => {
	const source = [
		'const actual = value as unknown as Shape;',
		'const narrowed = value as Shape;',
		'const withAngle = <Shape><unknown>value;',
		'const generated = `const ignored = value as unknown as Template;`;',
		'/* const ignored = value as unknown as Comment; */',
	].join('\n');

	expect(countCastAssertions(source, 'packages/create-strata/src/template.ts')).toEqual({
		double: 2,
		single: 1,
	});
});

test('published cast counts include assertions inside TSX expressions', () => {
	expect(
		countCastAssertions(
			'const item = <Item value={value as unknown as ItemValue} data={values as const} />;',
			'packages/strata-framework/cli/component.tsx',
		),
	).toEqual({ double: 1, single: 0 });
});
