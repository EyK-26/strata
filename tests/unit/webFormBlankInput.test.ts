import { describe, expect, test } from 'bun:test';

import { WebFormRequest } from '../../src/core/http/webFormRequest';
import { rule, type ValidationRule } from '../../src/core/validation/rules';

const refused = 'refused';

/** A rule list whose value a blank input cannot be, with a filled value it takes. */
const TYPES: ReadonlyArray<readonly [string, ValidationRule[], string, unknown]> = [
	['pattern', [rule.string(), rule.pattern(/^\d+$/)], '7', '7'],
	['number', [rule.number()], '7', 7],
	['json', [rule.json()], '[7]', [7]],
];

/** The leading rules, then what a blank input and a missing field give: nothing, null or a value. */
const CASES = [
	['required', () => [rule.required()], refused, refused],
	['sometimes, required', () => [rule.sometimes(), rule.required()], refused, {}],
	['sometimes', () => [rule.sometimes()], {}, {}],
	['nullable', () => [rule.nullable()], { code: null }, {}],
	['sometimes, nullable', () => [rule.sometimes(), rule.nullable()], { code: null }, {}],
	['default', () => [rule.optional().default('5')], 'default', 'default'],
	['sometimes, default', () => [rule.sometimes(), rule.optional().default('5')], {}, {}],
] as const;

async function submit(rules: readonly ValidationRule[], body: string): Promise<unknown> {
	const Request_ = WebFormRequest.rules({ code: [...rules] });

	const request = new Request('http://localhost/codes', {
		method: 'POST',
		headers: { 'content-type': 'application/x-www-form-urlencoded' },
		body,
	});

	try {
		return await new Request_().validate(request);
	} catch (error) {
		expect(String(Reflect.get(Object(error), 'name'))).toBe('ValidationError');

		return refused;
	}
}

describe('a blank form input', () => {
	for (const [type, typed, filled, read] of TYPES) {
		for (const [name, leading, blank, missing] of CASES) {
			test(`${name} ${type}: blank, missing and filled`, async () => {
				const rules = [...leading(), ...typed];

				// The default of a case reads as the type reads it.
				const fallback = type === 'number' ? 5 : '5';

				const expected = (outcome: unknown) =>
					outcome === 'default' ? { code: fallback } : outcome;

				expect(await submit(rules, 'code=')).toEqual(expected(blank));
				expect(await submit(rules, '')).toEqual(expected(missing));
				expect(await submit(rules, `code=${encodeURIComponent(filled)}`)).toEqual({ code: read });
			});
		}
	}

	test('says that a required field is required', async () => {
		const Request_ = WebFormRequest.rules({
			code: [rule.sometimes(), rule.required(), rule.string(), rule.pattern(/^\d+$/)],
		});

		const request = new Request('http://localhost/codes', {
			method: 'POST',
			headers: { 'content-type': 'application/x-www-form-urlencoded' },
			body: 'code=+',
		});

		await expect(new Request_().validate(request)).rejects.toMatchObject({
			details: { code: ['"code" is required.'] },
		});
	});
});
