import { describe, expect, test } from 'bun:test';

import { getRouteInventory } from '@getstrata/bootstrap/routePlan';
import { generateOpenApiSpec, renderTypeScriptSdk } from '@getstrata/core/openapi/generator';
import type { OpenApiOperation } from '@getstrata/core/openapi/registeredRoute';
import { validateOpenApiSpec } from '@getstrata/core/openapi/validate';

import { compileRouteMap } from '../../src/bootstrap/routeCompiler';

const metadata: OpenApiOperation = {
	summary: 'Create an order',
	parameters: [
		{
			name: 'Idempotency-Key',
			in: 'header',
			required: true,
			schema: { type: 'string', minLength: 16 },
		},
	],
	requestBody: {
		required: true,
		content: {
			'application/json': {
				schema: { type: 'object', properties: { quantity: { type: 'integer' } } },
			},
		},
	},
	responses: {
		'200': {
			description: 'Accepted',
			content: {
				'application/json': { schema: { type: 'object', properties: { id: { type: 'integer' } } } },
			},
		},
		'409': { description: 'Conflicting identity' },
	},
};

describe('application OpenAPI metadata', () => {
	test('registration preserves operation metadata without changing runtime handlers', () => {
		const handler = () => new Response('ok');

		const routes = compileRouteMap(
			{ '/api/v1/orders': { GET: handler, POST: handler } },
			{ middleware: ['api'], metadata: { '/api/v1/orders': { POST: metadata } } },
		);

		expect(routes['/api/v1/orders']).toHaveProperty('POST', handler);
		const spec = generateOpenApiSpec(getRouteInventory(routes));

		expect(spec.paths['/api/v1/orders']?.post).toMatchObject(metadata);
		expect(spec.paths['/api/v1/orders']?.get).not.toHaveProperty('parameters');
		expect(validateOpenApiSpec(spec)).toEqual([]);
		const sdk = renderTypeScriptSdk(spec);

		expect(sdk).toContain('headers: { "Idempotency-Key": string;');
		expect(sdk).toContain('show(options?: CallOptions)');
	});
	test('reports invalid path and duplicate header parameters', () => {
		const spec = generateOpenApiSpec([
			{
				method: 'GET',
				path: '/things/:id',
				middleware: [],
				openApi: {
					parameters: [
						{ name: 'id', in: 'path', schema: { type: 'integer' } },
						{ name: 'Key', in: 'header', schema: { type: 'string' } },
						{ name: 'key', in: 'header', schema: { type: 'string' } },
					],
				},
			},
		]);

		expect(validateOpenApiSpec(spec).join('\n')).toContain('required');
		expect(validateOpenApiSpec(spec).join('\n')).toContain('Duplicate');
	});
});

test('publishes executable route templates once with an origin-relative server', () => {
	const handler = () => Response.json({ id: 1 });

	const routes = compileRouteMap({
		'/api/v1/items/:id': { GET: handler },
		'/directory/:name': { GET: handler, HEAD: handler },
	});

	const spec = generateOpenApiSpec(getRouteInventory(routes));

	expect(spec.servers).toEqual([{ url: '/', description: 'Strata API' }]);
	expect(spec.paths['/api/v1/items/{id}']).toMatchObject({
		get: { parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }] },
	});
	expect(spec.paths['/api/v1/items/{id}']).not.toHaveProperty('head');
	expect(spec.paths['/directory/{name}']).toHaveProperty('head');
	expect(validateOpenApiSpec(spec)).toEqual([]);
});
