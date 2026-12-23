import { expect, test } from 'bun:test';

import { FormRequest, validationEndpoint } from '@getstrata/core/http/formRequest';
import {
	after,
	before,
	createTranslator,
	decimal,
	different,
	distinct,
	enumRule,
	message,
	multipleOf,
	prohibitedIf,
	required,
	requiredIf,
	requiredUnless,
	requiredWith,
	same,
	sometimes,
	stringRule,
	validateObject,
	validationObjectSchema,
	type ValidationRule,
} from '@getstrata/core/validation/rules';

test('conditional rules use only explicitly submitted sibling values', () => {
	const schema = {
		business: [requiredIf('type', 'company'), stringRule()],
		region: [requiredUnless('type', 'company')],
		code: [requiredWith('business', 'region')],
		internal: [prohibitedIf('type', 'company')],
	};

	const ok = { type: 'company', business: 'B', code: '1' };

	expect(validateObject(ok, schema)).toEqual({ business: 'B', code: '1' });
	expect(validateObject({ region: 'ok', code: 1 }, schema)).toEqual({ region: 'ok', code: 1 });
	for (const entry of [
		{},
		{ type: 'company', business: ' ' },
		{ region: 'US' },
		{ ...ok, internal: true },
	]) {
		expect(() => validateObject(entry, schema)).toThrow();
	}

	expect(requiredWith('constructor')('id', undefined, {})).toBeUndefined();
	expect(same('key')('x', 1, { key: 1 })).toBeUndefined();
	expect(different('key')('x', 1, { key: 1 })).toBeString();
	expect(() => validateObject({ key: 1, x: '1' }, { x: [same('key')] })).toThrow();
	expect(validateObject({ x: 'y' }, { x: [different('key')] })).toEqual({ x: 'y' });
	const partial = { name: [sometimes(), required(), stringRule()] } as const;

	expect(validateObject({}, partial)).toEqual({});
	expect(validationObjectSchema(partial).required).toBeUndefined();
	expect(() => validateObject({ name: '' }, partial)).toThrow();
	expect(validateObject({ name: 'Ann' }, partial)).toEqual({ name: 'Ann' });
});

test('prepare sibling values before strict conditions when field rules normalize input', async () => {
	class Order extends FormRequest.rules({
		type: [required(), enumRule(['business', 'person'])],
		company: [requiredIf('type', 'business'), stringRule()],
	}) {
		protected override prepareForValidation(payload: unknown) {
			if (
				!payload ||
				typeof payload !== 'object' ||
				Array.isArray(payload) ||
				!('type' in payload) ||
				typeof payload.type !== 'string'
			) {
				return payload;
			}

			return { ...payload, type: payload.type.trim() };
		}
	}

	const request = (body: unknown) =>
		new Request('https://example.test', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify(body),
		});

	const order = new Order();

	expect(enumRule(['business']).normalize('business ')).toBe('business');
	expect(
		requiredIf('type', 'business')('company', undefined, { type: 'business ' }),
	).toBeUndefined();

	await expect(order.validate(request({ type: 'business ' }))).rejects.toThrow();
	expect(await order.validate(request({ type: 'business ', company: 'Desk' }))).toEqual({
		type: 'business',
		company: 'Desk',
	});
	await expect(order.validate(request([{ type: 'person' }]))).rejects.toThrow();
});

test('date, set, decimal and exact numeric step constraints', () => {
	const valid = (rule: ValidationRule, value: unknown) =>
		expect(rule('x', value, { date: '2024-02-29' })).toBeUndefined();

	const invalid = (rule: ValidationRule, ...values: unknown[]) => {
		for (const value of values) {
			expect(rule('x', value, { date: '2024-02-29' })).toBeString();
		}
	};

	valid(before('date'), '2024-02-28');
	valid(after('2024-01-01'), '2024-01-02');
	valid(before('date'), undefined);
	invalid(after('date'), '2024-02-29', '2024-02-30', 'no');
	valid(distinct(), undefined);
	valid(distinct(), [1, 2, '1']);
	valid(distinct('id'), [{ id: 1 }, { id: 2 }]);
	invalid(distinct('id'), [{ id: 1 }, { id: 1 }], [{}]);
	valid(distinct('id'), [Object.assign(Object.create(null), { id: 1 })]);
	invalid(distinct('length'), ['x', 'yz'], [[], [1]], [null]);
	invalid(distinct('id'), [
		{
			get id() {
				throw new Error('Distinct must not invoke a getter.');
			},
		},
	]);
	invalid(distinct(), [{}], 1);
	valid(multipleOf(0.1), 0.3);
	valid(multipleOf(0.2), '0.4');
	valid(multipleOf(1e-7), 2e-7);
	valid(multipleOf(2), undefined);
	invalid(multipleOf(2), '9007199254740993', 1.2, 'a', Infinity);
	expect(() => multipleOf(0)).toThrow();
	valid(decimal(0), '100');
	valid(decimal(0, 2), '10.0');
	invalid(decimal(2), 1.2, '1.2', '10.200');
	valid(decimal(2), '1.20');
	expect(() => decimal(4, 1)).toThrow();
});

test('locale fallback and replacement are scoped to one application', () => {
	const entries = {
		en: { error: 'Bad :name', hint: 'Enter :field' },
		fr: { error: 'Invalide :name' },
	};

	const translate = createTranslator(entries, 'en');

	entries.fr.error = 'changed';
	expect(translate('fr-CA')('error', { name: 'TVA' })).toBe('Invalide TVA');
	expect(translate('fr')('hint')).toBe('Enter :field');
	expect(translate('other')('unknown')).toBe('unknown');
	expect(message(required(), translate('en')('error', { name: 'id' }))('id', null, {})).toBe(
		'Bad id',
	);
	expect(() => createTranslator({}, 'en')).toThrow();
});

test('validation-only routes run request hooks in order, never a controller', async () => {
	const events: string[] = [];

	class Example extends FormRequest.rules({ title: [required(), stringRule()] }) {
		override authorize(request: Request) {
			events.push('authorize');

			return request.headers.has('approved');
		}
		protected override prepareForValidation(payload: unknown) {
			events.push('prepare');

			return { title: payload };
		}
		protected override afterValidation(values: { title: string }) {
			events.push(values.title);
		}
	}

	const endpoint = validationEndpoint(Example);

	const request = (body: string) =>
		new Request('https://example.test', {
			method: 'POST',
			body,
			headers: { approved: 'yes', 'content-type': 'application/json' },
		});

	await expect(endpoint(new Request('https://example.test'))).rejects.toThrow();
	await expect(endpoint(request('""'))).rejects.toThrow();
	expect((await endpoint(request('" Test "'))).status).toBe(204);
	expect(events).toEqual(['authorize', 'authorize', 'prepare', 'authorize', 'prepare', 'Test']);
});
