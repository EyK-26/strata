import { describe, expect, test } from 'bun:test';

import { BadRequestError, ForbiddenError } from '@getstrata/core/errors/http';
import { FormRequest, QueryFormRequest } from '@getstrata/core/http/formRequest';
import {
	exists,
	integerRule,
	required,
	stringRule,
	unique,
} from '@getstrata/core/validation/rules';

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

describe('QueryFormRequest', () => {
	test('parses query strings into typed DTOs', () => {
		const request = new Request('http://example.test/widgets?page=2');

		expect(new WidgetListQueryRequest().validate(request)).toEqual({ page: 2 });
	});
});

test('schema-based form requests check only validated values against request-scoped lookups', async () => {
	const calls: unknown[] = [];

	class CreatePost extends FormRequest.rules({
		category: [required(), integerRule()],
		slug: [required(), stringRule()],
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
