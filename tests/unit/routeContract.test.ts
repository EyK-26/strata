import { expect, test } from 'bun:test';

import { getRouteInventory } from '@getstrata/bootstrap/routePlan';
import { FormRequest } from '@getstrata/core/http/formRequest';
import { defineJsonResource } from '@getstrata/core/http/resources';
import { generateOpenApiSpec } from '@getstrata/core/openapi/generator';
import { required, stringRule } from '@getstrata/core/validation/rules';

import { createHttpKernel } from '../../src/bootstrap/httpKernel';
import { compileRouteMap } from '../../src/bootstrap/routeCompiler';
import { ServiceContainer } from '../../src/core/contracts/container';

import { createMockDependencies } from './testHelpers';

const resource = defineJsonResource<{ title: string }>()({
	title: { schema: { type: 'string' }, read: ({ title }) => title },
});

const Input = FormRequest.rules({ title: [required(), stringRule()] });

const respond = () => Response.json({ title: 'Order' });

test('route contracts include pagination, item serialization and overrides for documented responses', () => {
	const kernel = createHttpKernel(createMockDependencies(new ServiceContainer()));

	const list = kernel.route(respond, {
		openApi: {
			pagination: true,
			resource,
			parameters: [{ name: 'query', in: 'query', schema: { type: 'string' } }],
			responses: { 200: { description: 'Orders page' } },
		},
	});

	const write = kernel.route(respond, { openApi: { body: Input, resource, status: 201 } });

	const routes = compileRouteMap({ '/orders': { GET: list, POST: write } });

	const inventory = getRouteInventory(routes);

	expect(inventory.find(({ method }) => method === 'GET')?.openApi).toMatchObject({
		parameters: [
			{
				name: 'page',
				in: 'query',
				schema: { type: 'integer', minimum: 1, default: 1, maximum: Number.MAX_SAFE_INTEGER },
			},
			{
				name: 'per_page',
				in: 'query',
				schema: { type: 'integer', minimum: 1, default: 15, maximum: 100 },
			},
			{ name: 'query', in: 'query', schema: { type: 'string' } },
		],
		responses: {
			400: { description: 'Invalid pagination query' },
			200: {
				description: 'Orders page',
				content: {
					'application/json': {
						schema: {
							type: 'object',
							required: ['data', 'meta'],
							properties: {
								data: { type: 'array', items: resource.schema },
								meta: { required: ['page', 'per_page', 'total', 'last_page'] },
							},
						},
					},
				},
			},
		},
	});
	expect(inventory.find(({ method }) => method === 'POST')?.openApi).toMatchObject({
		requestBody: { required: true, content: { 'application/json': { schema: Input.schema } } },
		responses: {
			400: { description: 'Malformed JSON request' },
			415: { description: 'Unsupported request media type' },
			422: { description: 'Request validation failed' },
			201: {
				description: 'Successful response',
				content: { 'application/json': { schema: resource.schema } },
			},
		},
	});
});

test('route declarations reject ambiguous request bodies and statuses without a JSON response body', () => {
	const kernel = createHttpKernel(createMockDependencies(new ServiceContainer()));

	for (const options of [{ body: {} }, { body: Input, requestBody: { content: {} } }]) {
		expect(() => kernel.route(respond, { openApi: options })).toThrow(
			'OpenAPI body requires a FormRequest schema and cannot be combined with requestBody.',
		);
	}

	expect(() => kernel.route(respond, { openApi: { bodyRequired: false } })).toThrow(
		'OpenAPI bodyRequired requires a body declaration.',
	);

	const optional = kernel.route(respond, { openApi: { body: Input, bodyRequired: false } });

	const [route] = getRouteInventory(compileRouteMap({ '/orders': { POST: optional } }));

	expect(route?.openApi?.requestBody).toMatchObject({
		required: false,
		content: { 'application/json': { schema: Input.schema } },
	});

	for (const status of [200.5, 199, 300, 204, 205]) {
		expect(() => kernel.route(respond, { openApi: { resource, status } })).toThrow(
			'OpenAPI JSON resources need a success status that permits a response body.',
		);
	}

	expect(() => kernel.route(respond, { openApi: { status: 201 } })).toThrow(
		'Declare a status under OpenAPI responses for routes without a JSON resource.',
	);
});

test('wrapping a model route preserves its record contract and merges its OpenAPI metadata', () => {
	const kernel = createHttpKernel(createMockDependencies(new ServiceContainer()));

	const model = kernel.bindModel(
		'id',
		async (id) => ({ id }),
		{ resource: 'orders', action: 'view', conceal: true },
		respond,
		{ openApi: { summary: 'Read an order' } },
	);

	const wrapped = kernel.route(model, { openApi: { operationId: 'readOrder' } });

	const [read, head] = getRouteInventory(compileRouteMap({ '/orders/:id': { GET: wrapped } }));

	expect(read).toMatchObject({
		method: 'GET',
		model: { parameter: 'id', action: 'view', conceal: true, etagEnabled: true },
		openApi: { summary: 'Read an order', operationId: 'readOrder' },
	});
	expect(head).toMatchObject({ method: 'HEAD', implicitHead: true, model: read?.model });
});

test('string-key model bindings preserve the key through route compilation and OpenAPI', () => {
	const kernel = createHttpKernel(createMockDependencies(new ServiceContainer()));

	const view = kernel.bindModelByKey(
		'sku',
		async (sku) => ({ sku }),
		{ resource: 'items', action: 'view' },
		respond,
	);

	const routes = getRouteInventory(compileRouteMap({ '/items/:sku': { GET: view } }));

	const operation = generateOpenApiSpec(routes).paths['/items/{sku}']?.get;

	expect(operation).toMatchObject({
		parameters: expect.arrayContaining([
			{ name: 'sku', in: 'path', required: true, schema: { type: 'string', minLength: 1 } },
		]),
	});
});
