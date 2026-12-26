import { expect, test } from 'bun:test';

import { FormRequest, validationEndpoint } from '#core/http/formRequest';
import {
	createTranslator,
	rule,
	validateObject,
	validationObjectSchema,
	type ValidationRule,
} from '#core/validation/rules';

test('conditional rules use only explicitly submitted sibling values', () => {
	const schema = {
		business: [rule.requiredIf('type', 'company'), rule.string()],
		region: [rule.requiredUnless('type', 'company')],
		code: [rule.requiredWith('business', 'region')],
		internal: [rule.prohibitedIf('type', 'company')],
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

	expect(rule.requiredWith('constructor')('id', undefined, {})).toBeUndefined();
	expect(rule.same('key')('x', 1, { key: 1 })).toBeUndefined();
	expect(rule.different('key')('x', 1, { key: 1 })).toBeString();
	expect(() => validateObject({ key: 1, x: '1' }, { x: [rule.same('key')] })).toThrow();
	expect(validateObject({ x: 'y' }, { x: [rule.different('key')] })).toEqual({ x: 'y' });
	const partial = { name: [rule.sometimes(), rule.required(), rule.string()] } as const;

	expect(validateObject({}, partial)).toEqual({});
	expect(validationObjectSchema(partial).required).toBeUndefined();
	expect(() => validateObject({ name: '' }, partial)).toThrow();
	expect(validateObject({ name: 'Ann' }, partial)).toEqual({ name: 'Ann' });
});

test('prepare sibling values before strict conditions when field rules normalize input', async () => {
	class Order extends FormRequest.rules({
		type: [rule.required(), rule.enum(['business', 'person'])],
		company: [rule.requiredIf('type', 'business'), rule.string()],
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

	expect(rule.enum(['business']).normalize('business ')).toBe('business');
	expect(
		rule.requiredIf('type', 'business')('company', undefined, { type: 'business ' }),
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

	valid(rule.before('date'), '2024-02-28');
	valid(rule.after('2024-01-01'), '2024-01-02');
	valid(rule.before('date'), undefined);
	invalid(rule.after('date'), '2024-02-29', '2024-02-30', 'no');
	valid(rule.distinct(), undefined);
	valid(rule.distinct(), [1, 2, '1']);
	valid(rule.distinct('id'), [{ id: 1 }, { id: 2 }]);
	invalid(rule.distinct('id'), [{ id: 1 }, { id: 1 }], [{}]);
	valid(rule.distinct('id'), [Object.assign(Object.create(null), { id: 1 })]);
	invalid(rule.distinct('length'), ['x', 'yz'], [[], [1]], [null]);
	invalid(rule.distinct('id'), [
		{
			get id() {
				throw new Error('Distinct must not invoke a getter.');
			},
		},
	]);
	invalid(rule.distinct(), [{}], 1);
	valid(rule.multipleOf(0.1), 0.3);
	valid(rule.multipleOf(0.2), '0.4');
	valid(rule.multipleOf(1e-7), 2e-7);
	valid(rule.multipleOf(2), undefined);
	invalid(rule.multipleOf(2), '9007199254740993', 1.2, 'a', Infinity);
	expect(() => rule.multipleOf(0)).toThrow();
	valid(rule.decimal(0), '100');
	valid(rule.decimal(0, 2), '10.0');
	invalid(rule.decimal(2), 1.2, '1.2', '10.200');
	valid(rule.decimal(2), '1.20');
	expect(() => rule.decimal(4, 1)).toThrow();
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
	expect(
		rule.message(rule.required(), translate('en')('error', { name: 'id' }))('id', null, {}),
	).toBe('Bad id');
	expect(() => createTranslator({}, 'en')).toThrow();
});

test('validation-only routes run request hooks in order, never a controller', async () => {
	const events: string[] = [];

	class Example extends FormRequest.rules({ title: [rule.required(), rule.string()] }) {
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

	const handler = validationEndpoint(Example);

	const endpoint = (request: Request) => handler({ request });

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
