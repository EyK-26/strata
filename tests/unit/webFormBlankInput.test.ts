import { describe, expect, test } from 'bun:test';

import { WebFormRequest } from '../../src/core/http/webFormRequest';
import {
	jsonRule,
	nullable,
	numberRule,
	optional,
	pattern,
	required,
	sometimes,
	stringRule,
	type ValidationRule,
} from '../../src/core/validation/rules';

const refused = 'refused';

/** A rule list whose value a blank input cannot be, with a filled value it takes. */
const TYPES: ReadonlyArray<readonly [string, ValidationRule[], string, unknown]> = [
	['pattern', [stringRule(), pattern(/^\d+$/)], '7', '7'],
	['number', [numberRule()], '7', 7],
	['json', [jsonRule()], '[7]', [7]],
];

/** The leading rules, then what a blank input and a missing field give: nothing, null or a value. */
const CASES = [
	['required', () => [required()], refused, refused],
	['sometimes, required', () => [sometimes(), required()], refused, {}],
	['sometimes', () => [sometimes()], {}, {}],
	['nullable', () => [nullable()], { code: null }, {}],
	['sometimes, nullable', () => [sometimes(), nullable()], { code: null }, {}],
	['default', () => [optional().default('5')], 'default', 'default'],
	['sometimes, default', () => [sometimes(), optional().default('5')], {}, {}],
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
			code: [sometimes(), required(), stringRule(), pattern(/^\d+$/)],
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
