import { describe, expect, test } from 'bun:test';

import { BadRequestError, ForbiddenError } from '#core/errors/http';
import { FormRequest, QueryFormRequest } from '#core/http/formRequest';
import { exists, rule, unique } from '#core/validation/rules';

class CreateWidgetRequest extends FormRequest<{ name: string }> {
	constructor(private readonly allowed: boolean = true) {
		super();
	}

	override authorize(): boolean {
		return this.allowed;
	}

	protected parse(payload: unknown): { name: string } {
		if (
			payload === null ||
			typeof payload !== 'object' ||
			Array.isArray(payload) ||
			typeof (payload as { name?: unknown }).name !== 'string' ||
			(payload as { name: string }).name.trim() === ''
		) {
			throw new BadRequestError('"name" is required and must be a string.');
		}

		return { name: (payload as { name: string }).name.trim() };
	}
}

class WidgetListQueryRequest extends QueryFormRequest<{ page: number }> {
	protected parseQuery(request?: Request): { page: number } {
		const value = new URL(request?.url ?? 'http://example.test/widgets').searchParams.get('page');

		if (value === null) {
			return { page: 1 };
		}

		const page = Number.parseInt(value, 10);

		if (!Number.isInteger(page) || page <= 0) {
			throw new BadRequestError('Invalid query parameter "page". Expected a positive integer.');
		}

		return { page };
	}
}

describe('FormRequest', () => {
	test('validates JSON bodies after authorize succeeds', async () => {
		const request = new Request('http://example.test/widgets', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ name: 'Relay' }),
		});

		await expect(new CreateWidgetRequest().validate(request)).resolves.toEqual({
			name: 'Relay',
		});
	});

	test('rejects unauthorized requests before parsing the body', async () => {
		const request = new Request('http://example.test/widgets', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ name: 'Relay' }),
		});

		await expect(new CreateWidgetRequest(false).validate(request)).rejects.toThrow(ForbiddenError);
	});
});

test('nested form validation evaluates each applicable leaf callback once per request', async () => {
	const calls: unknown[] = [];

	const option = rule.object({
		sku: [
			rule.required(),
			rule.string(),
			rule.maxLength(20),
			(_field, value) => {
				calls.push(value);

				return value === 'UNKNOWN' ? 'Select an available SKU.' : undefined;
			},
		],
		quantity: [rule.integer(), rule.optional().default(1)],
	});

	class StoreCheckout extends FormRequest.rules({
		orders: [
			rule.required(),
			rule.array(
				rule.object({
					lines: [rule.required(), rule.array(rule.object({ options: [rule.array(option)] }))],
				}),
			),
		],
	}) {}

	const request = (...skus: string[]) =>
		new Request('https://example.test/checkout', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({
				orders: [
					{
						lines: [{ options: skus.map((sku) => ({ sku, ignored: true, quantity: null })) }],
					},
				],
			}),
		});

	const form = new StoreCheckout();

	await expect(form.validate(request(' COFFEE-001 ', 'TEA-002'))).resolves.toEqual({
		orders: [
			{
				lines: [
					{
						options: [
							{ sku: 'COFFEE-001', quantity: 1 },
							{ sku: 'TEA-002', quantity: 1 },
						],
					},
				],
			},
		],
	});
	expect(calls).toEqual([' COFFEE-001 ', 'TEA-002']);
	await expect(form.validate(request('TEA-002', 'UNKNOWN'))).rejects.toMatchObject({
		status: 422,
		details: { 'orders.0.lines.0.options.1.sku': ['Select an available SKU.'] },
	});
	expect(calls).toEqual([' COFFEE-001 ', 'TEA-002', 'TEA-002', 'UNKNOWN']);
});

describe('QueryFormRequest', () => {
	test('parses query strings into typed DTOs', () => {
		const request = new Request('http://example.test/widgets?page=2');

		expect(new WidgetListQueryRequest().validate(request)).toEqual({ page: 2 });
	});
});

test('schema-based form requests check only validated values against request-scoped lookups', async () => {
	const calls: unknown[] = [];

	class CreatePost extends FormRequest.rules({
		category: [rule.required(), rule.integer()],
		slug: [rule.required(), rule.string()],
	}) {
		protected override databaseRules() {
			return {
				category: exists((id: number) => ({
					async first() {
						calls.push(id);

						return id === 10 ? { id } : null;
					},
				})),
				slug: unique((slug: string) => ({
					async first() {
						calls.push(slug);

						return slug === 'draft' ? { slug } : null;
					},
				})),
			};
		}
	}

	const request = (body: string) =>
		new Request('https://example.test/posts', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body,
		});

	await expect(
		new CreatePost().validate(request('{"category":"bad","slug":"draft"}')),
	).rejects.toMatchObject({ status: 422 });
	expect(calls).toEqual([]);
	await expect(
		new CreatePost().validate(request('{"category":"11","slug":"draft"}')),
	).rejects.toMatchObject({
		details: {
			category: ['The selected value does not exist.'],
			slug: ['The value is already in use.'],
		},
	});
	expect(calls).toEqual([11, 'draft']);
	await expect(
		new CreatePost().validate(request('{"category":"10","slug":"posted"}')),
	).resolves.toEqual({ category: 10, slug: 'posted' });
});

test('database rules receive the parameters of the route', async () => {
	const seen: unknown[] = [];

	class UpdatePost extends FormRequest.rules({ slug: [rule.string()] }) {
		protected override databaseRules(_request: Request, params: Readonly<Record<string, string>>) {
			seen.push(params.id);

			return undefined;
		}
	}

	const request = new Request('https://example.test/posts/7', {
		method: 'PUT',
		headers: { 'content-type': 'application/json' },
		body: '{"slug":"a"}',
	});

	Object.defineProperty(request, 'params', { value: { id: '7' } });
	await new UpdatePost().validate(request);
	expect(seen).toEqual(['7']);
});
