import { describe, expect, test } from 'bun:test';

import { ValidationError } from '#core/errors/http';
import {
	rule,
	validateObject,
	validationObjectSchema,
	type ValidationRule,
	type ValidationSchema,
} from '#core/validation/rules';

describe('validateObject', () => {
	test('returns validated values for a matching payload', () => {
		const result = validateObject(
			{ name: 'Acme Labs', slug: 'acme-labs' },
			{
				name: [rule.required(), rule.string(), rule.minLength(1), rule.maxLength(120)],
				slug: [rule.required(), rule.string(), rule.pattern(/^[a-z0-9-]+$/)],
			},
		);

		expect(result).toEqual({
			name: 'Acme Labs',
			slug: 'acme-labs',
		});
	});

	test('throws a validation error with field messages', () => {
		try {
			validateObject(
				{ name: '', slug: 'Bad Slug' },
				{
					name: [rule.required(), rule.string(), rule.minLength(1)],
					slug: [rule.required(), rule.string(), rule.pattern(/^[a-z0-9-]+$/)],
				},
			);
			throw new Error('Expected validateObject to throw.');
		} catch (error) {
			expect(error).toBeInstanceOf(ValidationError);
			expect((error as ValidationError).details).toEqual({
				name: ['"name" is required.'],
				slug: ['"slug" has an invalid format.'],
			});
		}
	});

	test('validates enum values', () => {
		expect(() =>
			validateObject(
				{ status: 'invalid' },
				{
					status: [rule.required(), rule.enum(['draft', 'active'])],
				},
			),
		).toThrow(ValidationError);
	});

	test('validates integer and email rules', () => {
		expect(() =>
			validateObject(
				{ priority: 'high', email: 'not-an-email' },
				{
					priority: [rule.required(), rule.integer()],
					email: [rule.required(), rule.email()],
				},
			),
		).toThrow(ValidationError);

		const result = validateObject(
			{ priority: '3', email: 'ops@example.com' },
			{
				priority: [rule.required(), rule.integer()],
				email: [rule.required(), rule.email()],
			},
		);

		expect(result).toEqual({
			priority: 3,
			email: 'ops@example.com',
		});
	});

	test('counts trimmed Unicode code points for JSON Schema string lengths', () => {
		const one = {
			name: [rule.required(), rule.string(), rule.minLength(1), rule.maxLength(1)],
		} as const;

		const two = {
			name: [rule.required(), rule.string(), rule.minLength(2), rule.maxLength(2)],
		} as const;

		expect(validateObject({ name: ' 📦 ' }, one)).toEqual({ name: '📦' });
		expect(() => validateObject({ name: ' 📦 ' }, two)).toThrow(ValidationError);
		expect(validateObject({ name: ' e\u0301 ' }, two)).toEqual({ name: 'e\u0301' });
		expect(() => validateObject({ name: ' e\u0301 ' }, one)).toThrow(ValidationError);
		expect(validationObjectSchema(one)).toMatchObject({
			properties: { name: { allOf: [{ type: 'string' }, { minLength: 1 }, { maxLength: 1 }] } },
		});
	});

	test('length shortcuts agree with Unicode iteration at both bounds', () => {
		for (const input of ['', 'a', ' ab ', '📦', '📦x', '📦📦', 'e\u0301', '界'.repeat(2048)]) {
			const length = Array.from(input.trim()).length;

			for (const limit of [0, 1, 2, 3, 5, 120, 2048]) {
				expect(rule.minLength(limit)(input, 'field', {}) === undefined).toBe(length >= limit);
				expect(rule.maxLength(limit)(input, 'field', {}) === undefined).toBe(length <= limit);
			}
		}
	});

	test('validates optional, string, length, integer range, and positive integer rules', () => {
		expect(rule.optional()('value', 'name', {})).toBeUndefined();

		expect(rule.string()(42, 'name', {})).toBe('"name" must be a string.');
		// PostgreSQL text cannot store U+0000: a 422 here instead of a 500 from the database.
		expect(rule.string()('a\0b', 'name', {})).toBe('"name" must not contain a NUL character.');
		expect(() =>
			validateObject({ name: 'a\u0000b' }, { name: [rule.required(), rule.string()] }),
		).toThrow(ValidationError);
		expect(rule.maxLength(3)('abcd', 'name', {})).toContain('at most 3');
		expect(rule.maxLength(3)(42, 'name', {})).toBeUndefined();
		expect(rule.minLength(3)(42, 'name', {})).toBeUndefined();
		expect(rule.email()(null, 'email', {})).toBeUndefined();
		expect(rule.integer({ minimum: 1 })(0, 'count', {})).toContain('positive integer');
		expect(rule.integer({ minimum: 1 })('', 'count', {})).toBeUndefined();
		expect(rule.integer({ minimum: 1, maximum: 5 })(9, 'count', {})).toContain('between 1 and 5');
		expect(rule.integer({ minimum: 1, maximum: 5 })('', 'count', {})).toBeUndefined();
		expect(rule.pattern(/^[a-z]+$/)(42, 'slug', {})).toBeUndefined();

		expect(() =>
			validateObject(null, {
				name: [rule.required()],
			}),
		).toThrow(ValidationError);
	});
});

describe('complete safe integer validation', () => {
	const rules = [
		rule.integer(),
		rule.integer({ minimum: 1 }),
		rule.integer({ minimum: 1, maximum: 10 }),
	];

	test('rejects malformed retained values without coercing objects', () => {
		const unsafe: unknown[] = [
			'2oops',
			'2.5',
			'2e3',
			'0x2',
			'2 3',
			' ',
			2.5,
			NaN,
			Infinity,
			9007199254740992,
			'9007199254740993',
			true,
			[],
			[2],
			{},
			{
				toString() {
					throw new Error('must not coerce');
				},
			},
		];

		for (const check of rules) {
			for (const value of unsafe) {
				expect(() => validateObject({ quantity: value }, { quantity: [check] })).toThrow(
					ValidationError,
				);
			}
		}
	});
	test('coerces valid form integers and preserves optional/required contracts', () => {
		for (const check of rules) {
			for (const value of [2, '2', ' +02 ']) {
				expect(validateObject({ quantity: value }, { quantity: [check] })).toEqual({
					quantity: 2,
				});
			}

			for (const value of [undefined, null, '']) {
				expect(check(value, 'quantity', {})).toBeUndefined();
			}

			expect(() =>
				validateObject({ quantity: '' }, { quantity: [rule.required(), check] }),
			).toThrow(ValidationError);
		}

		expect(rule.integer()(Number.MAX_SAFE_INTEGER, 'n', {})).toBeUndefined();
		expect(rule.integer()(Number.MIN_SAFE_INTEGER, 'n', {})).toBeUndefined();
		expect(rule.integer()('-02', 'n', {})).toBeUndefined();
		expect(rule.integer({ minimum: 1 })('0', 'n', {})).toBe('"n" must be a positive integer.');
		expect(rule.integer({ minimum: 0, maximum: 10 })(0, 'n', {})).toBeUndefined();
		expect(rule.integer({ minimum: 0, maximum: 10 })(10, 'n', {})).toBeUndefined();
		expect(rule.integer({ minimum: 0, maximum: 10 })(11, 'n', {})).toBe(
			'"n" must be an integer between 0 and 10.',
		);
	});
	test('says which single bound an integer broke, and describes it', () => {
		expect(rule.integer({ maximum: 5 })(6, 'n', {})).toBe('"n" must be an integer of at most 5.');
		expect(rule.integer({ minimum: -5 })(-6, 'n', {})).toBe(
			'"n" must be an integer of at least -5.',
		);
		expect(rule.integer({ maximum: 5 }).schema).toEqual({
			type: 'integer',
			minimum: Number.MIN_SAFE_INTEGER,
			maximum: 5,
		});
	});
	test('offers opt-in JSON-number-only rules', () => {
		for (const check of [
			rule.integer({ allowNumericStrings: false }),
			rule.integer({ minimum: 1, allowNumericStrings: false }),
			rule.integer({ minimum: 0, maximum: 10, allowNumericStrings: false }),
		]) {
			expect(validateObject({ n: 2 }, { n: [check] })).toEqual({ n: 2 });
			expect(() => validateObject({ n: '2' }, { n: [check] })).toThrow(ValidationError);
		}
	});
	test('rejects invalid range configurations before validating requests', () => {
		const configurations: Array<[min: number, max: number]> = [
			[2, 1],
			[NaN, 2],
			[0, Infinity],
			[0.5, 2],
			[0, 9007199254740992],
		];

		for (const [min, max] of configurations) {
			expect(() => rule.integer({ minimum: min, maximum: max })).toThrow(TypeError);
		}
	});
});

describe('typed normalization', () => {
	test('normalizes only selected fields without mutating input', () => {
		const input = {
			name: ' Relay ',
			quantity: ' +02 ',
			status: ' active ',
			numericFlag: '1',
			ignored: true,
		};

		const result = validateObject(input, {
			name: [rule.required(), rule.string()],
			quantity: [rule.required(), rule.string(), rule.integer()],
			status: [rule.required(), rule.string(), rule.enum(['draft', 'active'])],
			numericFlag: [rule.boolean(), rule.number()],
		});

		expect(result).toEqual({ name: 'Relay', quantity: 2, status: 'active', numericFlag: true });
		expect(input).toEqual({
			name: ' Relay ',
			quantity: ' +02 ',
			status: ' active ',
			numericFlag: '1',
			ignored: true,
		});
	});

	test('omits absent optional typed values and retains untyped custom rules', () => {
		expect(
			validateObject(
				{ n: '', name: null, status: null },
				{
					n: [rule.integer()],
					name: [rule.string()],
					status: [rule.enum(['active'])],
				},
			),
		).toEqual({});
		expect(validateObject({ n: null }, { n: [rule.integer()] })).toEqual({});
		expect(
			validateObject(
				{ custom: ' value ' },
				{
					custom: [rule.required(), (value) => (value === ' value ' ? undefined : 'invalid')],
				},
			),
		).toEqual({ custom: 'value' });
	});

	test('email and enum rules enforce their inferred string types', () => {
		for (const value of [42, false, [], {}]) {
			expect(() =>
				validateObject(
					{ email: value },
					{
						email: [rule.required(), rule.email()],
					},
				),
			).toThrow(ValidationError);
			expect(() =>
				validateObject(
					{ status: value },
					{
						status: [rule.required(), rule.enum(['active'])],
					},
				),
			).toThrow(ValidationError);
		}

		expect(
			validateObject(
				{ email: ' person@example.test ' },
				{
					email: [rule.required(), rule.email()],
				},
			),
		).toEqual({ email: 'person@example.test' });
	});

	test('retains field names safely in output and error details', () => {
		const schema = Object.fromEntries([['__proto__', [rule.required(), rule.string()]]]);

		const payload = JSON.parse('{"__proto__":"text"}');

		expect(Object.hasOwn(validateObject(payload, schema), '__proto__')).toBe(true);
		try {
			validateObject({}, schema);
			throw new Error('Expected validation failure.');
		} catch (error) {
			expect(error).toBeInstanceOf(ValidationError);
			const details = error instanceof ValidationError ? error.details : undefined;

			expect(
				details !== null && typeof details === 'object' && Object.hasOwn(details, '__proto__'),
			).toBe(true);
		}
	});
});

test('validation infers and normalizes nested form values, defaults and labels', () => {
	const schema = {
		published: { label: 'Published', rules: [rule.boolean(), rule.optional().default(false)] },
		content: [
			rule.required(),
			rule.object({ url: [rule.required(), rule.url()], date: [rule.required(), rule.date()] }),
		],
		prices: [rule.required(), rule.array(rule.number())],
	};

	expect(
		validateObject(
			{
				content: { url: 'https://example.test/post', date: '2024-02-29', extra: 'ignored' },
				prices: ['1.25', 2],
			},
			schema,
		),
	).toEqual({
		published: false,
		content: { url: 'https://example.test/post', date: '2024-02-29' },
		prices: [1.25, 2],
	});

	try {
		validateObject(
			{
				published: 'sure',
				content: { url: 'ftp://example.test', date: '2025-02-29' },
				prices: ['oops'],
			},
			schema,
		);
		throw new Error('Expected invalid input to fail');
	} catch (error) {
		expect(error).toBeInstanceOf(ValidationError);
		expect(error).toHaveProperty('details', {
			published: ['"Published" must be a boolean.'],
			'content.url': ['"url" must be an absolute HTTP(S) URL.'],
			'content.date': ['"date" must be a date such as 2026-01-31.'],
			'prices.0': ['"prices.0" must be a finite number.'],
		});
	}

	expect(rule.message(rule.minLength(1), 'Please enter a title.')('', 'title', {})).toBe(
		'Please enter a title.',
	);
	expect(rule.string()('\ud800', 'title', {})).toBe('"title" must be well-formed Unicode.');
});

test('typed form inputs preserve normalization and reject malformed values', () => {
	const tags = ['one', 'two'];

	const result = validateObject(
		{ enabled: '1', tags },
		{ enabled: [rule.boolean()], tags: [rule.array()] },
	);

	expect(result).toEqual({ enabled: true, tags: ['one', 'two'] });
	expect(result.tags).not.toBe(tags);
	expect(rule.enum(['active'])(null, 'status', {})).toBeUndefined();
	expect(() => rule.optional().default(null)).toThrow('An optional field default must be present.');
	expect(rule.pattern(/^post$/i)('POST', 'slug', {})).toBeUndefined();
	expect(rule.pattern(/^post$/i)).not.toHaveProperty('schema');
	expect(rule.url()('https://example.test/\0', 'address', {})).toContain('absolute HTTP(S) URL');
	expect(rule.date()('2025-1-3', 'when', {})).toContain('must be a date such as');
	expect(rule.array()('one,two', 'items', {})).toContain('must be an array');
	expect(rule.number({ allowNumericStrings: false })('2', 'amount', {})).toContain('finite number');
});

test('nested fields propagate unexpected application rule failures', () => {
	const failure = new Error('rule unavailable');

	const nested = rule.object({
		value: [
			() => {
				throw failure;
			},
		],
	});

	expect(() => validateObject({ item: { value: 'valid' } }, { item: [nested] })).toThrow(failure);
});

test('custom normalized rules and explicit error overrides keep their contracts', () => {
	const calls: unknown[] = [];

	const item = Object.assign(
		(value: unknown) => {
			calls.push(value);

			return value === 'wrong' ? 'wrong item' : undefined;
		},
		{ valueKind: 'string' as const, normalize: (value: unknown) => String(value).trim() },
	);

	const schema = {
		item: [item],
		items: [rule.array(item)],
		product: [rule.message(rule.object({ sku: [rule.required()] }), 'Select a product.')],
	};

	expect(validateObject({ item: ' a ', items: [' b '] }, schema)).toEqual({
		item: 'a',
		items: ['b'],
	});
	expect(calls).toEqual([' a ', ' b ']);
	expect(validateObject({ product: { sku: 'A' } }, schema)).toEqual({ product: { sku: 'A' } });

	expect(() => validateObject({ items: ['wrong'], product: {} }, schema)).toThrow(
		expect.objectContaining({
			details: { 'items.0': ['wrong item'], product: ['Select a product.'] },
		}),
	);
	expect(() => validateObject({ items: [null] }, { items: [rule.array(rule.integer())] })).toThrow(
		expect.objectContaining({ details: { 'items.0': ['"items.0" must have a valid value.'] } }),
	);
	expect(() =>
		validateObject({}, { quantity: [rule.optional().default(''), rule.integer()] }),
	).toThrow(
		expect.objectContaining({
			details: { quantity: ['"quantity" must have a valid default value.'] },
		}),
	);
	const undefinedOutput = Object.assign(() => undefined, {
		valueKind: 'string' as const,
		normalize: () => undefined,
	});

	expect(() =>
		validateObject({ quantity: 'valid input' }, { quantity: [rule.required(), undefinedOutput] }),
	).toThrow(
		expect.objectContaining({ details: { quantity: ['"quantity" must have a valid value.'] } }),
	);
});

test('describes canonical JSON defaults and leaves application-only defaults out of metadata', () => {
	const cycle: Record<string, unknown> = {};

	cycle.self = cycle;

	const schema = {
		quantity: [rule.required(), rule.integer(), rule.optional().default(2)],
		regions: [rule.array(), rule.optional().default([{ code: 'ES', enabled: true }, null])],
		createdAt: [rule.optional().default(new Date(0))],
		cycle: [rule.optional().default(cycle)],
		infinite: [rule.optional().default(Infinity)],
		method: [rule.required(), rule.string(), rule.enum(['pickup', 'delivery'])],
	};

	expect(validationObjectSchema(schema)).toEqual({
		type: 'object',
		required: ['method'],
		properties: {
			quantity: {
				type: 'integer',
				minimum: Number.MIN_SAFE_INTEGER,
				maximum: Number.MAX_SAFE_INTEGER,
				default: 2,
			},
			regions: { type: 'array', default: [{ code: 'ES', enabled: true }, null] },
			createdAt: {},
			cycle: {},
			infinite: {},
			method: { allOf: [{ type: 'string' }, { type: 'string', enum: ['pickup', 'delivery'] }] },
		},
	});
});

test('dates refuse the year zero, which PostgreSQL does not have', () => {
	for (const rules of [{ at: [rule.date()] }, { at: [rule.timestamp()] }]) {
		for (const at of ['0000-01-01', '0000-01-01T00:00:00Z']) {
			expect(() => validateObject({ at }, rules)).toThrow(ValidationError);
		}
	}

	expect(validateObject({ at: '0001-01-01' }, { at: [rule.date()] })).toEqual({ at: '0001-01-01' });
});

test('a date and time is held to the years 0001 to 9999 as an instant, whatever its offset', () => {
	const rules = { at: [rule.timestamp()] };

	for (const at of ['9999-12-31T23:59:59-14:00', '0001-01-01T00:00:00+14:00']) {
		expect(() => validateObject({ at }, rules)).toThrow(ValidationError);
	}

	for (const at of ['9999-12-31T23:59:59+14:00', '0001-01-01T00:00:00-14:00']) {
		expect(validateObject({ at }, rules)).toEqual({ at });
	}
});

test('rule.present() refuses only an absent or null value', () => {
	const rules = { data: [rule.present()] } as const;

	for (const data of [[], {}, '', 0, false]) {
		expect(validateObject({ data }, rules)).toEqual({ data });
	}

	for (const payload of [{}, { data: null }]) {
		expect(() => validateObject(payload, rules)).toThrow(ValidationError);
	}

	expect(validationObjectSchema(rules)).toMatchObject({ required: ['data'] });
});

describe('nullable and dateTimeRule', () => {
	const rules = {
		due: [rule.nullable(), rule.date()],
		at: [rule.required(), rule.timestamp()],
	} as const;

	test('keep an explicit null and describe it', () => {
		expect(validateObject({ due: null, at: '2026-01-02T03:04:05Z' }, rules)).toEqual({
			due: null,
			at: '2026-01-02T03:04:05Z',
		});
		expect(validateObject({ at: '2026-01-02T03:04:05Z' }, rules)).not.toHaveProperty('due');
		expect(() => validateObject({ due: 'soon', at: null }, rules)).toThrow(ValidationError);
		expect(validationObjectSchema(rules)).toMatchObject({
			properties: {
				due: { anyOf: [{ type: 'string', format: 'date' }, { type: 'null' }] },
				at: { type: 'string', format: 'date-time' },
			},
		});
	});

	for (const [value, accepted] of [
		['2026-01-02T03:04:05.123456Z', true],
		['2026-01-02T03:04+05:30', true],
		[' 2026-01-02T03:04:05Z ', true],
		['2026-01-02T03:04:05', false],
		['2026-01-02', false],
		['2026-02-30T00:00:00Z', false],
		['2026-13-01T00:00:00Z', false],
		['2026-01-02T24:00:00Z', false],
		['2026-01-02T03:04:05+15:00', false],
		[5, false],
	] as const) {
		test(`dateTimeRule ${accepted ? 'accepts' : 'rejects'} ${JSON.stringify(value)}`, () => {
			const run = () => validateObject({ at: value }, { at: [rule.required(), rule.timestamp()] });

			if (accepted) {
				expect(run().at).toBe(String(value).trim());
			} else {
				expect(run).toThrow(ValidationError);
			}
		});
	}
});

test('a bigint rule takes a signed 64-bit integer as text, whole', () => {
	const bigint = rule.bigint();

	for (const value of ['0', '-1', '9223372036854775807', '-9223372036854775808']) {
		expect(bigint(value, 'id', {})).toBeUndefined();
		expect(bigint.normalize(` ${value} `)).toBe(value);
	}

	for (const value of [
		'9223372036854775808',
		'-9223372036854775809',
		'99999999999999999999',
		'01',
		'1.5',
		'1e3',
		'x',
		5,
	]) {
		expect(bigint(value, 'id', {})).toBe('"id" must be a 64-bit integer in a string.');
	}

	// A key is positive.
	expect(rule.bigint(1n)('0', 'id', {})).toBeDefined();
	expect(rule.bigint(1n)('1', 'id', {})).toBeUndefined();
});

test('a rule of your own that takes one argument receives the value', () => {
	const seen: unknown[] = [];

	const check = (value: unknown) => {
		seen.push(value);

		return value === 'taken' ? 'Taken.' : undefined;
	};

	expect(validateObject({ name: 'taken2' }, { name: [check] })).toEqual({ name: 'taken2' });
	expect(() => validateObject({ name: 'taken' }, { name: [check] })).toThrow();
	expect(seen).toEqual(['taken2', 'taken']);
});

describe('before and after compare moments', () => {
	const event = (start: ValidationRule, end: ValidationRule) => ({
		start: [rule.optional(), start],
		end: [end, rule.after('start')],
	});

	const errors = (payload: unknown, schema: ValidationSchema) => {
		try {
			validateObject(payload, schema);

			return {};
		} catch (error) {
			return (error as ValidationError).details;
		}
	};

	const late = { end: ['"end" must be after "start".'] };

	const timestamps = event(rule.timestamp(), rule.timestamp());

	const dates = event(rule.date(), rule.date());

	const mixed = event(rule.date(), rule.timestamp());

	test.each([
		['two timestamps', timestamps, '2026-03-01T10:00:00Z', '2026-03-01T11:00:00Z', {}],
		['two offsets', timestamps, '2026-03-01T10:00:00+02:00', '2026-03-01T09:00:00Z', {}],
		['one instant', timestamps, '2026-03-01T10:00:00Z', '2026-03-01T12:00:00+02:00', late],
		['two dates', dates, '2026-03-01', ' 2026-03-02 ', {}],
		['one date', dates, '2026-03-01', '2026-03-01', late],
		['after midnight UTC', mixed, '2026-03-01', '2026-03-01T00:00:01Z', {}],
		['at midnight UTC', mixed, '2026-03-01', '2026-03-01T00:00:00Z', late],
	])('%s', (_name, schema, start, end, expected) => {
		expect(errors({ start, end }, schema)).toEqual(expected);
	});

	test('a literal bound may be a timestamp', () => {
		const schema = { day: [rule.date(), rule.before('2026-03-01T12:00:00Z')] };

		expect(errors({ day: '2026-03-01' }, schema)).toEqual({});
		expect(errors({ day: '2026-03-02' }, schema)).toEqual({
			day: ['"day" must be before "2026-03-01T12:00:00Z".'],
		});
	});

	test.each(['2026-02-30', '2026-3-1', '2026-03-01T12:00:00', '2026-03-01 12:00:00Z'])(
		'a literal bound that states no moment is refused with the rule: %s',
		(bound) => {
			expect(() => rule.before(bound)).toThrow(RangeError);
			expect(() => rule.after(bound)).toThrow(RangeError);
		},
	);

	test('a compared field is read as it was sent, without its default', () => {
		const schema = {
			start: [rule.optional().default('2026-01-01'), rule.date()],
			end: [rule.date(), rule.after('start')],
		};

		expect(validateObject({ end: '2020-01-01' }, schema)).toEqual({
			start: '2026-01-01',
			end: '2020-01-01',
		});
	});

	test.each([{}, { start: null }])('an end with no start to compare passes: %o', (start) => {
		expect(errors({ ...start, end: '2026-03-01' }, dates)).toEqual({});
	});

	test('a malformed value is the one refusal, about its own field', () => {
		expect(errors({ start: 'soon', end: '2026-03-01' }, dates)).toEqual({
			start: ['"start" must be a date such as 2026-01-31.'],
		});
		expect(errors({ start: '2026-03-01', end: 'soon' }, dates)).toEqual({
			end: ['"end" must be a date such as 2026-01-31.'],
		});
		expect(errors({ end: 'soon' }, { end: [rule.after('2026-01-01')] })).toEqual({
			end: ['"end" must be after "2026-01-01".'],
		});
	});
});

describe('json() refuses the text the database cannot store, as string() does', () => {
	const schema = { data: [rule.json()] };

	const nul = '"data" must not contain a NUL character.';

	const surrogate = '"data" must be well-formed Unicode.';

	test.each([
		['text', 'a\u0000b', nul],
		['text in an array', [1, ['a\u0000']], nul],
		['a value', { a: { b: '\ud800' } }, surrogate],
		['a key', { a: [{ 'k\u0000': 1 }] }, nul],
		['a lone surrogate in a key', { '\udc00': null }, surrogate],
	])('in %s', (_name, data, message) => {
		expect(() => validateObject({ data }, schema)).toThrow(
			expect.objectContaining({ details: { data: [message] } }),
		);
	});

	test('and takes every other value as it is, however deep', () => {
		let data: unknown = { '📦': ['Žluťoučký', 1, true, null, ' padded '] };

		for (let depth = 0; depth < 50_000; depth++) {
			data = [data];
		}

		expect(validateObject({ data }, schema).data).toBe(data);
	});

	test('and ends on a value that holds itself', () => {
		const data: { self?: unknown } = {};

		data.self = data;

		expect(rule.json()(data, 'data', {})).toBeUndefined();
	});
});
