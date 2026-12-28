import { expect, test } from 'bun:test';

import { defineRoutes, get } from '#bootstrap/routes';
import { generateOpenApiSpec } from '#core/openapi/generator';
import type { RegisteredRoute } from '#core/openapi/registeredRoute';

import { ServiceContainer } from '../../src/core/contracts/container';
import { moduleRoutes } from '../helpers/compileRoutes';
import { record } from '../helpers/routeRules';

import { createMockDependencies } from './testHelpers';

const model = { parameter: 'id', action: 'view', etagEnabled: true };

/** A resource as `output` takes it, with a schema of its own. */
const resourceOf = (schema: object) => Object.assign(() => ({}), { schema });

function declared(options: object) {
	return moduleRoutes(createMockDependencies(new ServiceContainer()), {
		modules: [
			{
				name: 'application',
				// As a caller without types would write it.
				routes: defineRoutes({ find: get('/find', () => null, options as never) }),
			},
		],
	});
}

test('OpenAPI describes enabled credential alternatives and refuses conflicting browser cookie ownership', () => {
	const account: RegisteredRoute = {
		method: 'GET',
		path: '/api/v1/account',
		record: record({
			auth: 'required',
			credentials: {
				bearer: true,
				basic: true,
				sessionCookies: ['dev_session', 'prod_session'],
				workspace: 'required',
			},
		}),
	};

	const optional: RegisteredRoute = {
		method: 'GET',
		path: '/api/v1/about',
		record: record({ tokens: 'identity', credentials: { bearer: true } }),
	};

	const document = generateOpenApiSpec([account, optional]);

	expect(document.paths[account.path]?.get).toMatchObject({
		security: [
			{ bearerAuth: [] },
			{ basicAuth: [] },
			{ sessionCookieDevelopment: [] },
			{ sessionCookieProduction: [] },
		],
		'x-strata-workspace': 'required',
	});
	expect(document.paths[optional.path]?.get).toMatchObject({ security: [{ bearerAuth: [] }, {}] });
	expect(document.components.securitySchemes).toMatchObject({
		sessionCookieDevelopment: { type: 'apiKey', in: 'cookie', name: 'dev_session' },
		sessionCookieProduction: { type: 'apiKey', in: 'cookie', name: 'prod_session' },
		basicAuth: { type: 'http', scheme: 'basic' },
	});
	expect(() =>
		generateOpenApiSpec([
			account,
			{
				...account,
				path: '/api/v1/other',
				record: record({
					auth: 'required',
					credentials: { bearer: false, sessionCookies: ['different_session', 'prod_session'] },
				}),
			},
		]),
	).toThrow('OpenAPI routes disagree on security scheme sessionCookieDevelopment.');
});

test('OpenAPI route model contracts merge named parameters and document both read and write preconditions', () => {
	const path = '/api/v1/orders/:id';

	const document = generateOpenApiSpec([
		{
			method: 'GET',
			path,
			record: record({ model: { ...model, conceal: false, etag: true } }),
			openApi: {
				parameters: [
					{ name: 'id', in: 'path', schema: { type: 'string' }, description: 'Order identifier' },
					{ name: 'if-none-match', in: 'header', schema: { type: 'integer' } },
				],
				responses: {
					206: { description: 'Selected representation' },
					304: { description: 'Same snapshot' },
				},
			},
		},
		{
			method: 'PUT',
			path,
			record: record({ model: { ...model, action: 'update', requireIfMatch: true } }),
		},
		{
			method: 'PATCH',
			path,
			record: record({ surface: 'web', model: { ...model, action: 'update', conceal: true } }),
		},
		{
			method: 'GET',
			path: '/api/v1/optional/:id',
			record: record({ model: { ...model, etag: true } }),
			openApi: { responses: { default: { description: 'Negotiated' } } },
		},
	]);

	const operations = document.paths['/api/v1/orders/{id}'];

	expect(operations?.get).toMatchObject({
		parameters: [
			{
				name: 'id',
				in: 'path',
				schema: { type: 'integer', minimum: 1 },
				required: true,
				description: 'Order identifier',
			},
			{ name: 'If-None-Match', in: 'header', schema: { type: 'string' }, required: false },
			{ name: 'If-Match', in: 'header', schema: { type: 'string' }, required: false },
		],
		responses: {
			200: {
				headers: { ETag: { schema: { type: 'string' } } },
			},
			206: {
				description: 'Selected representation',
			},
			304: { description: 'Same snapshot', headers: { ETag: { schema: { type: 'string' } } } },
			403: { description: 'Forbidden' },
			404: { description: 'Record not found' },
			412: { description: 'If-Match precondition failed' },
		},
	});
	expect(operations?.get).not.toHaveProperty('responses.206.headers.ETag');
	expect(operations?.put).not.toHaveProperty('responses.403');
	expect(operations?.put).toHaveProperty('responses.404.description', 'Record not found');
	expect(operations?.put).toMatchObject({
		parameters: [
			expect.objectContaining({ name: 'id' }),
			expect.objectContaining({ name: 'If-Match', required: true }),
			expect.objectContaining({ name: 'If-None-Match', required: false }),
		],
		responses: {
			412: { description: 'Precondition failed or required If-Match header is missing' },
		},
	});
	expect(operations?.patch).toMatchObject({
		parameters: [
			expect.objectContaining({ name: 'id' }),
			expect.objectContaining({ name: 'If-Match', required: false }),
			expect.objectContaining({ name: 'If-None-Match', required: false }),
		],
		responses: { 412: { description: 'Precondition failed' } },
	});
	expect(operations?.patch).not.toHaveProperty('responses.403');
	expect(document.paths['/api/v1/optional/{id}']?.get).toMatchObject({
		responses: {
			200: {
				description: 'Successful response',
				headers: { ETag: { schema: { type: 'string' } } },
			},
			304: { description: 'Not modified', headers: { ETag: { schema: { type: 'string' } } } },
			default: { description: 'Negotiated' },
		},
	});
});

test('a route limit of its own is documented, the API limit of every route is not', () => {
	const spec = generateOpenApiSpec([
		{ method: 'GET', path: '/general', record: record({ throttle: 'api' }) },
		{ method: 'GET', path: '/named', record: record({ throttle: 'reports' }) },
	]);

	expect(JSON.stringify(spec.paths['/general'])).not.toMatch(/429|throttle/);
	expect(JSON.stringify(spec.paths['/named'])).toContain('429');
});

test('gives every refusal the error body unless it declares its own or is SCIM', () => {
	const own = { 'text/plain': { schema: { type: 'string' } } };

	const openApi = {
		responses: {
			404: { description: 'Missing' },
			409: { description: 'Taken', content: own },
		},
	};

	const { paths } = generateOpenApiSpec([
		{ method: 'GET', path: '/plain', openApi },
		{ method: 'GET', path: '/scim', record: record({ audience: 'scim' }), openApi },
	]);

	const responses = (path: string) => Reflect.get(Object(paths[path]), 'get').responses;

	expect(responses('/plain')[404].content).toHaveProperty('application/json');
	expect(responses('/plain')[409].content).toEqual(own);
	expect(responses('/scim')[404]).not.toHaveProperty('content');
});

test.each<[string, object]>([
	[
		'a request body',
		{
			openApi: {
				requestBody: {
					content: {
						'application/json': {
							schema: { properties: { note: { type: 'string', nullable: true } } },
						},
					},
				},
			},
		},
	],
	[
		'a parameter',
		{ openApi: { parameters: [{ name: 'q', in: 'query', schema: { nullable: true } }] } },
	],
	[
		'the default response',
		{
			openApi: {
				responses: {
					default: {
						description: 'Other',
						content: { 'application/json': { schema: { type: 'string', nullable: true } } },
					},
				},
			},
		},
	],
	['an output schema', { output: resourceOf({ type: 'object', allOf: [{ nullable: false }] }) }],
])('%s with "nullable" stops the boot and names the route', (_where, options) => {
	expect(() => declared(options)).toThrow(
		`Route "api.find": An OpenAPI schema says "nullable", which OpenAPI 3.1 does not have: write type: ['string', 'null'].`,
	);
});

test('a schema that contains itself is refused as a cycle', () => {
	const schema: Record<string, unknown> = { type: 'object' };

	schema.items = schema;

	expect(() => declared({ output: resourceOf(schema) })).toThrow(
		'Route "api.find": Route metadata must not contain cycles',
	);
});

test('a property and an example may be called nullable', () => {
	expect(() =>
		declared({
			output: resourceOf({
				type: 'object',
				properties: { nullable: { type: 'boolean' } },
				example: { nullable: true },
			}),
		}),
	).not.toThrow();
});
