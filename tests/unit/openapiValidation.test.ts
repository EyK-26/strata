import { expect, test } from 'bun:test';

import type { OpenApiSpec } from '@getstrata/core/openapi/generator';
import { validateOpenApiSpec } from '@getstrata/core/openapi/validate';

function spec(overrides: Partial<OpenApiSpec> = {}): OpenApiSpec {
	return {
		openapi: '3.1.0',
		info: { title: 'Shop', version: '1.0.0' },
		servers: [],
		paths: { '/orders': { get: { responses: { '200': { description: 'OK' } } } } },
		components: { securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer' } } },
		...overrides,
	};
}

test('a well-formed 3.x spec has no errors', () => {
	expect(validateOpenApiSpec(spec())).toEqual([]);
});

test('reports a non-3.x version, empty paths and a missing bearer scheme', () => {
	expect(
		validateOpenApiSpec(spec({ openapi: '2.0', paths: {}, components: { securitySchemes: {} } })),
	).toEqual([
		'OpenAPI version must be 3.x.',
		'OpenAPI spec must include at least one path.',
		'Missing bearerAuth security scheme.',
	]);
});

test('reports relative paths and operations without responses', () => {
	expect(validateOpenApiSpec(spec({ paths: { orders: { post: {} } } }))).toEqual([
		"Path must start with '/': orders",
		'Operation POST orders is missing responses.',
	]);
});
