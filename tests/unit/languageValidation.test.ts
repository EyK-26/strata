/** Every text validation shows is translated, once, with the field named in the same language. */
import { afterEach, describe, expect, test } from 'bun:test';

import { ValidationError } from '#core/errors/http';
import { shapeFormValues } from '#core/http/formValues';
import { parsePaginationQuery } from '#core/http/pagination';
import {
	parseMultipartUpload,
	parseMultipartUploadStream,
	validateUploadFile,
} from '#core/http/parseMultipartUpload';
import { parsePositiveIntParam } from '#core/http/validation';
import { setLanguages } from '#core/language/language';
import {
	exists,
	rule,
	unique,
	validateDatabaseRules,
	validateObject,
	type ValidationSchema,
} from '#core/validation/rules';
import { fileReader, imageReader } from '#core/validation/uploads';

import { useMarkedLanguage } from '../helpers/markedLanguage';

/** The field errors `work` is refused with. */
async function refusal(work: () => unknown): Promise<Record<string, string[]>> {
	try {
		await work();
	} catch (error) {
		expect(error).toBeInstanceOf(ValidationError);

		return (error as ValidationError).details as Record<string, string[]>;
	}

	throw new Error('Nothing was refused.');
}

const failures = (schema: ValidationSchema, payload: Record<string, unknown>) =>
	refusal(() => validateObject(payload, schema));

/** The one message of `name`, refused by `rules`. */
async function message(rules: ValidationSchema[string], payload: Record<string, unknown>) {
	const details = await failures({ field: rules }, payload);

	const [first] = Object.values(details);

	expect(first).toHaveLength(1);

	return first?.[0] as string;
}

const png = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 0]);

const image = (bytes: number) => new File([new Uint8Array(bytes)], 'a.png', { type: 'image/png' });

type Row = readonly [rules: ValidationSchema[string], value: unknown, text: string];

const given = (value: unknown) => (value === undefined ? {} : { field: value });

const none: readonly Row[] = [];

/** One failing input per message of each rule; a rule that refuses nothing has none. */
const rows: Record<keyof typeof rule, readonly Row[]> = {
	required: [[[rule.required()], '', '"field" is required.']],
	present: [[[rule.present()], null, '"field" is required.']],
	optional: none,
	nullable: none,
	sometimes: none,
	json: none,
	string: [
		[[rule.string()], 1, '"field" must be a string.'],
		[[rule.string()], 'a\0', '"field" must not contain a NUL character.'],
		[[rule.string()], '\uD800', '"field" must be well-formed Unicode.'],
	],
	integer: [
		[[rule.integer()], 'x', '"field" must be an integer.'],
		[[rule.integer({ minimum: 1 })], 0, '"field" must be a positive integer.'],
		[[rule.integer({ minimum: 2 })], 0, '"field" must be an integer of at least 2.'],
		[[rule.integer({ maximum: 2 })], 3, '"field" must be an integer of at most 2.'],
		[[rule.integer({ minimum: 1, maximum: 2 })], 3, '"field" must be an integer between 1 and 2.'],
	],
	bigint: [[[rule.bigint()], 'x', '"field" must be a 64-bit integer in a string.']],
	number: [[[rule.number()], 'x', '"field" must be a finite number.']],
	boolean: [[[rule.boolean()], 'x', '"field" must be a boolean.']],
	enum: [[[rule.enum(['a', 'b'])], 'c', '"field" must be one of: a, b.']],
	array: [
		[[rule.array()], 'x', '"field" must be an array.'],
		[[rule.array(rule.integer())], 'x', '"field" must be an array of valid values.'],
	],
	object: [
		[[rule.object({ a: [rule.string()] })], 'x', '"field" must be an object with valid fields.'],
	],
	file: [
		[[rule.file({ types: ['image/png'] })], 'x', '"field" must be a file that is not empty.'],
		[
			[rule.file({ types: ['image/png'], maxBytes: 3 })],
			image(4),
			'"field" must not be larger than 3 B.',
		],
		[
			[rule.file({ types: ['image/jpeg'] })],
			image(4),
			'"field" has a file type that is not accepted.',
		],
	],
	email: [[[rule.email()], 'x', '"field" must be a valid email address.']],
	url: [[[rule.url()], 'x', '"field" must be an absolute HTTP(S) URL.']],
	date: [[[rule.date()], 'x', '"field" must be a date such as 2026-01-31.']],
	timestamp: [
		[
			[rule.timestamp()],
			'x',
			'"field" must be a date and time with a time zone, such as 2026-01-31T14:00:00Z.',
		],
	],
	decimal: [
		[[rule.decimal(2)], '1', '"field" must be a number such as 12.50.'],
		[[rule.decimal(0)], '1.5', '"field" must be a number such as 12.'],
	],
	minLength: [
		[[rule.minLength(1)], ' ', '"field" must be at least 1 character.'],
		[[rule.minLength(2)], 'a', '"field" must be at least 2 characters.'],
	],
	maxLength: [
		[[rule.maxLength(1)], 'ab', '"field" must be at most 1 character.'],
		[[rule.maxLength(2)], 'abc', '"field" must be at most 2 characters.'],
	],
	pattern: [[[rule.pattern(/^a$/)], 'b', '"field" has an invalid format.']],
	multipleOf: [[[rule.multipleOf(5)], 7, '"field" must be a multiple of 5.']],
	confirmed: [[[rule.confirmed('field')], 'a', '"field" confirmation does not match.']],
	same: [[[rule.same('other')], 'a', '"field" must match "other".']],
	different: [[[rule.different('other')], undefined, '']],
	distinct: [
		[[rule.distinct()], [1, 1], '"field" must contain distinct values.'],
		[[rule.distinct()], 'x', '"field" must be an array.'],
	],
	before: [[[rule.before('2020-01-01')], '2021-01-01', '"field" must be before "2020-01-01".']],
	after: [[[rule.after('2020-01-01')], '2019-01-01', '"field" must be after "2020-01-01".']],
	requiredIf: [[[rule.requiredIf('other', undefined)], '', '"field" is required.']],
	requiredUnless: [[[rule.requiredUnless('other', 1)], '', '"field" is required.']],
	requiredWith: [[[rule.requiredWith('field_two')], undefined, '']],
	prohibitedIf: [[[rule.prohibitedIf('other', undefined)], 'a', '"field" is prohibited.']],
	message: none,
};

describe('a full language', () => {
	useMarkedLanguage();

	test('has a row for every rule', () => {
		expect(Object.keys(rows).sort()).toEqual(Object.keys(rule).sort());
	});

	for (const [name, list] of Object.entries(rows)) {
		for (const [index, [rules, value, text]] of list.entries()) {
			// Rows without a text need a sibling and are written out below.
			if (text) {
				test(`rule.${name} ${index}`, async () => {
					expect(await message(rules, given(value))).toBe(`[[${text}]]`);
				});
			}
		}
	}

	test('the rules that read another field', async () => {
		expect(
			await failures(
				{ a: [rule.different('email')], c: [rule.requiredWith('email')] },
				{ a: 1, email: 1 },
			),
		).toEqual({ a: ['[["a" must differ from "<<email>>".]]'], c: ['[["c" is required.]]'] });
		expect(await failures({ c: [rule.requiredWith('b')] }, { b: 1 })).toEqual({
			c: ['[["c" is required.]]'],
		});
	});

	test('a label and another field are looked up, raw names too', async () => {
		expect(
			await failures(
				{
					address: { label: 'email', rules: [rule.required()] },
					password: [rule.same('current_password')],
					code: [rule.before('name')],
					'items.0': [rule.required()],
				},
				{ password: 'a', code: '2020-01-01' },
			),
		).toEqual({
			address: ['[["<<email>>" is required.]]'],
			password: ['[["<<password>>" must match "<<current_password>>".]]'],
			code: ['[["<<code>>" must be before "<<name>>".]]'],
			'items.0': ['[["items.0" is required.]]'],
		});
	});

	test('the items of an array and the fields of an object', async () => {
		expect(await failures({ items: [rule.array(rule.integer())] }, { items: ['x'] })).toEqual({
			'items.0': ['[["items.0" must be an integer.]]'],
		});
		expect(
			await failures(
				{ items: [rule.array(rule.object({ a: [rule.string()] }))] },
				{ items: [{ a: 1 }] },
			),
		).toEqual({ 'items.0.a': ['[["a" must be a string.]]'] });
		// An item rule of the author that yields nothing for a value it accepted.
		const silent = Object.assign(() => undefined, {
			valueKind: 'string' as const,
			normalize: () => undefined,
		});

		expect(await failures({ items: [rule.array(silent)] }, { items: ['x'] })).toEqual({
			'items.0': ['[["items.0" must have a valid value.]]'],
		});
	});

	test('a required or default value that does not survive its rule', async () => {
		const silent = Object.assign(() => undefined, {
			valueKind: 'string' as const,
			normalize: () => undefined,
		});

		expect(
			await failures(
				{ name: [rule.required(), silent], email: [rule.optional().default('x'), silent] },
				{ name: 'a' },
			),
		).toEqual({
			name: ['[["<<name>>" must have a valid value.]]'],
			email: ['[["<<email>>" must have a valid default value.]]'],
		});
	});

	test('a form posts a field twice, or text that is no JSON', async () => {
		const schema = {
			name: [rule.string()],
			email: { label: 'password', rules: [rule.json()] },
		};

		expect(
			await refusal(() =>
				shapeFormValues({ name: ['a', 'b'], email: ['{'] }, schema, { checkboxes: true }),
			),
		).toEqual({
			name: ['[["<<name>>" must be submitted only once.]]'],
			email: ['[["<<password>>" must be valid JSON.]]'],
		});
		expect(
			await refusal(() => shapeFormValues({ email: ['1', '2'] }, schema, { checkboxes: true })),
		).toEqual({ email: ['[["<<password>>" must be submitted only once.]]'] });
	});

	test('the database rules', async () => {
		const found = () => ({ first: async () => ({}) });

		const missing = () => ({ first: async () => null });

		expect(
			await refusal(() =>
				validateDatabaseRules({ a: 1, b: 2 }, { a: exists(missing), b: unique(found) }),
			),
		).toEqual({
			a: ['[[The selected value does not exist.]]'],
			b: ['[[The value is already in use.]]'],
		});
	});

	test('a refused file says why at its field', async () => {
		const file = rule.file({ types: ['image/png'], maxBytes: 100 });

		const reason = async (input: File) => (await refusal(() => file.verify(input, 'name'))).name;

		expect(await reason(image(4))).toEqual([
			'[[Uploaded content does not match its declared type.]]',
		]);
		expect(await reason(new File(['GIF89a......'], 'a.gif', { type: 'image/gif' }))).toEqual([
			'[[This file type is not accepted.]]',
		]);
		expect(await reason(new File([], 'a.png', { type: 'image/png' }))).toEqual([
			'[[Uploaded file is empty.]]',
		]);
		expect(await reason(new File([new Uint8Array(101)], 'a.png', { type: 'image/png' }))).toEqual([
			'[[The upload must not be larger than 100 B.]]',
		]);
	});

	test('an image that is no image, too large, or grows', async () => {
		const broken = new File([png], 'a.png', { type: 'image/png' });

		expect((await refusal(() => imageReader()(broken))).image).toEqual(['[[Invalid image.]]']);

		const wide = await new Bun.Image(
			Buffer.from(
				'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
				'base64',
			),
		)
			.resize(20, 20)
			.png()
			.bytes();

		const valid = new File([new Uint8Array(wide)], 'a.png', { type: 'image/png' });

		expect((await refusal(() => imageReader({ maxWidth: 10 })(valid))).image).toEqual([
			'[[Image dimensions exceed the limit.]]',
		]);
		expect(await refusal(() => fileReader({ types: ['image/gif'] })(valid))).toEqual({
			file: ['[[This file type is not accepted.]]'],
		});
	});

	test('the refusals of an upload', async () => {
		const request = (entries: [string, File | string][]) => {
			const form = new FormData();

			for (const [name, value] of entries) {
				form.append(name, value);
			}

			return new Request('http://example.test/', { method: 'POST', body: form });
		};

		const text = (body: string | Uint8Array<ArrayBuffer>, type = 'text/plain') =>
			new File([body], 'a.txt', { type });

		// A text with values is made translated; a plain one is looked up where it leaves.
		const cases: readonly [() => Promise<unknown>, string][] = [
			[
				() => validateUploadFile('x' as unknown as File, 'name'),
				'[[Missing upload field "<<name>>".]]',
			],
			[() => validateUploadFile(text('')), 'Uploaded file is empty.'],
			[
				() => validateUploadFile(text('abcd'), 'file', { maxBytes: 3, allowUnknownMime: false }),
				'[[The upload must not be larger than 3 B.]]',
			],
			[
				() => validateUploadFile(text('a', 'application/x-evil')),
				'[[File type "application/x-evil" is not allowed.]]',
			],
			[
				() => validateUploadFile(text('abc', 'image/png')),
				'Uploaded content does not match its declared type.',
			],
			[
				() => validateUploadFile(text(new Uint8Array([255, 254]))),
				'Uploaded text must contain valid UTF-8 text.',
			],
			[
				() => parseMultipartUploadStream(request([['other', 'x']]), 'name'),
				'[[Missing upload field "<<name>>".]]',
			],
			[
				() => parseMultipartUploadStream(request([['file', text('a', 'application/x-evil')]])),
				'[[File type "application/x-evil" is not allowed.]]',
			],
			[() => parseMultipartUpload(request([['file', text('')]])), 'Uploaded file is empty.'],
			[
				() =>
					parseMultipartUpload(
						request([
							['file', text('a')],
							['file', text('b')],
						]),
					),
				'Only one uploaded file is accepted.',
			],
		];

		for (const [work, expected] of cases) {
			await expect(work()).rejects.toThrow(expected);
		}
	});
});

describe('the texts of an author', () => {
	afterEach(() => setLanguages());

	const german = {
		tag: 'de',
		messages: {
			quantity: 'Menge',
			'Give a name.': 'Gib einen Namen an.',
			'Too odd.': 'Zu ungerade.',
			'Closed.': 'Geschlossen.',
			'":field" is required.': '":field" fehlt.',
		},
	};

	test('a label, a field name, rule.message, a custom rule and an own error', async () => {
		setLanguages({ files: [german], fixed: german, vary: [] });

		expect(
			await failures(
				{
					amount: { label: 'quantity', rules: [rule.required()] },
					quantity: [rule.required()],
					name: [rule.message(rule.required(), 'Give a name.')],
					odd: [() => 'Too odd.'],
				},
				{},
			),
		).toEqual({
			amount: ['"Menge" fehlt.'],
			quantity: ['"Menge" fehlt.'],
			name: ['Gib einen Namen an.'],
			odd: ['Zu ungerade.'],
		});
		expect(new ValidationError('x', { form: 'Closed.' }).details).toEqual({
			form: 'Geschlossen.',
		});
	});
});

test('a message replaced by the author still marks a failure inside an array', async () => {
	expect(
		await message([rule.array(rule.message(rule.integer(), 'Whole only.'))], { field: ['x'] }),
	).toBe('Whole only.');
});

describe('a URL with a wrong page number or id', () => {
	useMarkedLanguage();

	test('is refused in the language', () => {
		const page = (query: string) => () =>
			parsePaginationQuery(new Request(`http://example.test/?${query}`));

		expect(page('page=x')).toThrow(
			'[[Invalid query parameter "page". Expected a positive integer.]]',
		);
		expect(page('per_page=1000')).toThrow(
			'[[Invalid query parameter "per_page". Maximum allowed value is 100.]]',
		);
		// A text without values is looked up where it leaves.
		expect(page(`page=${Number.MAX_SAFE_INTEGER}`)).toThrow(
			'Invalid query parameter "page". The page is out of range.',
		);
		expect(() => parsePositiveIntParam('abc', 'id')).toThrow(
			'[[Invalid id. Expected a positive integer.]]',
		);
	});
});
