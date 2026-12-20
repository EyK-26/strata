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

test('reports a non-3.x version and empty paths', () => {
	expect(
		validateOpenApiSpec(spec({ openapi: '2.0', paths: {}, components: { securitySchemes: {} } })),
	).toEqual(['OpenAPI version must be 3.x.', 'OpenAPI spec must include at least one path.']);
});

test('reports relative paths and operations without responses', () => {
	expect(validateOpenApiSpec(spec({ paths: { orders: { post: {} } } }))).toEqual([
		"Path must start with '/': orders",
		'Operation POST orders is missing responses.',
	]);
});

test('requires parameters and registered credentials for referenced operations', () => {
	expect(
		validateOpenApiSpec(
			spec({
				paths: {
					'/orders/{id}': {
						get: { responses: { '200': { description: 'OK' } }, security: [{ session: [] }] },
					},
				},
			}),
		),
	).toEqual([
		'Operation GET /orders/{id} is missing path parameter id.',
		'Unknown security scheme session on GET /orders/{id}.',
	]);
});

test('reports duplicate operation IDs across paths and parameter identities within an operation', () => {
	const read = { operationId: 'readOrder', responses: { '200': { description: 'OK' } } };

	const document = spec({
		paths: {
			'/orders/{id}': {
				get: {
					...read,
					parameters: [
						{ name: 'id', in: 'path', required: true, schema: { type: 'string' } },
						{ name: 'If-Match', in: 'header', schema: { type: 'string' } },
						{ name: 'if-match', in: 'header', schema: { type: 'string' } },
						{ name: 'unused', in: 'path', required: true, schema: { type: 'string' } },
					],
				},
			},
			'/orders/by-name': { get: read },
		},
	});

	expect(validateOpenApiSpec(document)).toEqual([
		'Duplicate parameter if-match on GET /orders/{id}.',
		'Path parameter unused must be required and match /orders/{id}.',
		'Duplicate operationId readOrder on GET /orders/by-name.',
	]);
});

test('requires a published media type for request bodies and a nonempty operation identifier', () => {
	const responses = { 200: { description: 'OK' } };

	const document = spec({
		paths: {
			'/orders': {
				post: { responses, operationId: ' ', requestBody: { required: true, content: {} } },
				get: { responses, operationId: 7 },
			},
		},
	});

	expect(validateOpenApiSpec(document)).toEqual([
		'Request body on POST /orders is missing content.',
		'OperationId on POST /orders must be a non-empty string.',
		'OperationId on GET /orders must be a non-empty string.',
	]);
});
