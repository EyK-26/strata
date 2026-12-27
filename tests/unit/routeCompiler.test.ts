import { expect, test } from 'bun:test';

import { resolveHttpResponsePolicy } from '../../src/bootstrap/httpResponsePolicy';
import { compileRoutes, type RouteSource } from '../../src/bootstrap/routeCompiler';
import { getRouteInventory } from '../../src/bootstrap/routePlan';
import { convertAppRoutesToBunRoutes, createWebServer } from '../../src/bootstrap/web/server';
import { ServiceContainer } from '../../src/core/contracts/container';
import { generateOpenApiSpec } from '../../src/core/openapi/generator';
import { validateOpenApiSpec } from '../../src/core/openapi/validate';
import { compileMaps } from '../helpers/compileRoutes';
import { kernelRoutes } from '../helpers/kernelRoutes';

import { createMockDependencies } from './testHelpers';

const handler = () => new Response('ok');

/** The compiled map with what it lists. */
function compile(sources: readonly RouteSource[]) {
	const routes = compileRoutes(sources);

	return { routes, inventory: getRouteInventory(routes) };
}

test('normalizes path and methods and merges disjoint operations in declaration order', () => {
	const plan = compile([
		{
			name: 'read',
			routes: { items: { get: handler } },
			metadata: { items: { GET: { summary: 'Read' } } },
		},
		{ name: 'write', routes: { '/items': { post: handler } } },
	]);

	expect(Object.keys(plan.routes)).toEqual(['/items']);
	expect(Object.keys(plan.routes['/items'] ?? {})).toEqual(['GET', 'POST']);
	expect(plan.inventory.map(({ method }) => method)).toEqual(['GET', 'POST', 'HEAD']);
});

test('uses the effective kernel policy for each method and the implicit HEAD', () => {
	const routes = kernelRoutes(
		createMockDependencies(new ServiceContainer()),
		(kernel) => ({
			'/notes': {
				GET: kernel.route(handler, { auth: 'required', token: 'identity' }),
				POST: handler,
			},
			'/accepted': { GET: new Response('accepted', { status: 202 }) },
			'/session': { GET: kernel.route(handler, { auth: 'required' }) },
		}),
		'api',
		{
			'/notes': {
				GET: {
					operationId: 'readNotes',
					responses: {
						'200': {
							description: 'Notes',
							content: { 'application/json': { schema: { type: 'array' } } },
						},
					},
				},
			},
		},
	);

	const inventory = getRouteInventory(routes);

	const notes = inventory.filter(({ path }) => path === '/notes');

	expect(notes.map(({ method, middleware }) => [method, middleware])).toEqual([
		['GET', ['global', 'api', 'csrf', 'token:identity', 'authenticated', 'throttle:api']],
		['POST', ['global', 'api', 'csrf', 'throttle:api']],
		['HEAD', ['global', 'api', 'csrf', 'token:identity', 'authenticated', 'throttle:api']],
	]);
	expect(Object.isFrozen(notes[0]?.middleware)).toBe(true);

	const paths = generateOpenApiSpec(inventory).paths;

	expect(paths['/notes']?.get).toMatchObject({
		operationId: 'readNotes',
		security: [{ bearerAuth: [] }],
		responses: { '200': { description: 'Notes' }, '401': { description: 'Unauthorized' } },
	});
	expect(paths['/notes']?.head).toBeUndefined();
	expect(notes[2]?.implicitHead).toBe(true);
	expect(notes[2]?.openApi).not.toHaveProperty('operationId');
	expect(notes[2]?.openApi).not.toHaveProperty('responses.200.content');
	expect(paths['/accepted']?.get).toHaveProperty('responses.202');
	expect(paths['/session']?.get).toHaveProperty('x-strata-token-access', 'denied');
});

test('a compile classifies each route value once', () => {
	let classifications = 0;

	const bundle = {
		get [Symbol.toStringTag]() {
			classifications++;

			return 'HTMLBundle';
		},
	};

	const plan = compile([
		{ name: 'bundle', routes: { '/bundle': bundle } },
		{ name: 'read', routes: { '/read': { GET: handler } } },
	]);

	expect(classifications).toBe(1);
	expect<unknown>(plan.routes['/bundle']).toBe(bundle);
});

test('reports the declared route and module when rejecting a method handler', () => {
	expect(() => compile([{ name: 'orders', routes: { '/items/:id': { PATCH: 7 } } }])).toThrow(
		'Invalid route handler: PATCH /items/:id (orders)',
	);
});

test('rejects duplicate aliases, method aliases, parameter shapes, invalid handlers and orphan metadata before publication', () => {
	const published = compile([{ name: 'existing', routes: { '/kept': handler } }]).routes;

	const before = getRouteInventory(published);

	for (const sources of [
		[{ name: 'duplicate', routes: { items: handler, '/items': handler } }],
		[{ name: 'duplicate method', routes: { '/items': { get: handler, GET: handler } } }],
		[
			{
				name: 'aliases',
				routes: { '/items/:id': { GET: handler }, '/items/:name': { POST: handler } },
			},
		],
		[{ name: 'bad method', routes: { '/items': { BANANA: handler } } }],
		[{ name: 'bad handler', routes: { '/items': { POST: 'invalid' } } }],
		[{ name: 'empty', routes: { '/items': {} } }],
		[{ name: 'date', routes: { '/items': new Date() } }],
		[{ name: 'map', routes: { '/items': new Map() } }],
		[{ name: 'directory path', routes: { '/items': { dir: '.' } } }],
		[{ name: 'directory options', routes: { '/items/*': { dir: '.', invalid: true } } }],
		[{ name: 'orphan path', routes: {}, metadata: { '/missing': { GET: {} } } }],
		[
			{
				name: 'orphan method',
				routes: { '/items': { POST: handler } },
				metadata: { '/items': { GET: {} } },
			},
		],
	]) {
		expect(() => compile(sources)).toThrow();
		expect(getRouteInventory(published)).toEqual(before);
	}
});

test('copies and deeply freezes inventory without freezing caller-owned metadata', () => {
	const schema = { type: 'object', properties: { id: { type: 'integer' } } };

	const metadata = {
		'/items': {
			POST: {
				tags: ['items'],
				responses: { '200': { description: 'OK', content: { 'application/json': { schema } } } },
			},
		},
	};

	const plan = compile([{ name: 'items', routes: { '/items': { POST: handler } }, metadata }]);

	schema.properties.id.type = 'string';
	metadata['/items'].POST.tags.push('changed');
	expect(plan.inventory[0]?.openApi?.tags).toEqual(['items']);
	const storedSchema =
		plan.inventory[0]?.openApi?.responses?.['200']?.content?.['application/json']?.schema;

	expect(storedSchema).toEqual({ type: 'object', properties: { id: { type: 'integer' } } });
	expect(Object.isFrozen(storedSchema)).toBe(true);
	expect(Object.isFrozen(plan.inventory)).toBe(true);
	expect(Object.isFrozen(plan.inventory[0]?.openApi?.tags)).toBe(true);
	expect(Object.isFrozen(getRouteInventory(plan.routes)[0]?.middleware)).toBe(true);
	expect(Object.isFrozen(plan.routes['/items'])).toBe(true);
});

test('rejects executable and cyclic metadata', () => {
	const cycle: Record<string, unknown> = {};

	cycle.self = cycle;
	for (const schema of [{ default: () => {} }, cycle]) {
		expect(() =>
			compile([
				{
					name: 'bad',
					routes: { '/items': handler },
					metadata: {
						'/items': {
							GET: {
								responses: {
									'200': {
										description: 'OK',
										content: { 'application/json': { schema: schema as never } },
									},
								},
							},
						},
					},
				},
			]),
		).toThrow('metadata');
	}
});

test('bare handlers publish GET and HEAD only; native files keep wildcard OpenAPI operations', () => {
	const plan = compile([
		{
			name: 'bare',
			routes: {
				'/items': handler,
				'/download': Bun.file(new URL('../fixtures/native/index.html', import.meta.url)),
			},
			metadata: {
				'/items': { GET: { operationId: 'readItems', summary: 'Read items' } },
				'/download': { GET: { operationId: 'download' } },
			},
		},
	]);

	expect(plan.inventory.map(({ method, path }) => `${method} ${path}`)).toEqual([
		'* /download',
		'GET /download',
		'GET /items',
		'HEAD /items',
	]);
	const spec = generateOpenApiSpec([...plan.inventory]);

	expect(Object.keys(spec.paths['/items'] ?? {})).toEqual(['get']);
	expect(spec.paths['/items']?.get).toMatchObject({
		operationId: 'readItems',
		summary: 'Read items',
	});
	expect(Object.keys(spec.paths['/download'] ?? {})).toEqual([
		'get',
		'head',
		'post',
		'put',
		'delete',
		'patch',
		'options',
		'trace',
	]);
	expect(validateOpenApiSpec(spec)).toEqual([]);
	// A contract for a method the bare handler does not serve has no handler.
	expect(() =>
		compile([
			{
				name: 'bare',
				routes: { '/items': handler },
				metadata: { '/items': { POST: { operationId: 'createItem' } } },
			},
		]),
	).toThrow('OpenAPI metadata has no API handler: POST /items');
});

test('compiled inventory matches the served method dispatch of bare, fallback, GET and static routes', async () => {
	const plan = compile([
		{
			name: 'actual',
			routes: {
				'/bare': handler,
				'/fallback/*': handler,
				'/read': { GET: handler },
				'/static': new Response('static'),
			},
		},
	]);

	const server = Bun.serve({
		port: 0,
		routes: convertAppRoutesToBunRoutes(plan.routes) as never,
		fetch: () => new Response('missing', { status: 404 }),
	});

	try {
		for (const [path, method, status] of [
			['/bare', 'GET', 200],
			['/bare', 'HEAD', 200],
			['/bare', 'TRACE', 405],
			['/bare', 'POST', 405],
			['/bare', 'PROPFIND', 405],
			['/fallback/any', 'TRACE', 200],
			['/fallback/any', 'POST', 200],
			['/read', 'GET', 200],
			['/read', 'HEAD', 200],
			['/read', 'POST', 405],
			['/static', 'GET', 200],
			['/static', 'POST', 200],
			['/static', 'TRACE', 405],
		] as const) {
			const response = await fetch(new URL(path, server.url), { method });

			expect(`${method} ${path} ${response.status}`).toBe(`${method} ${path} ${status}`);
			const template = path.startsWith('/fallback/') ? '/fallback/*' : path;

			const represented = plan.inventory.some(
				(entry) => entry.path === template && (entry.method === method || entry.method === '*'),
			);

			expect(represented).toBe(status === 200);

			if (status === 405) {
				expect(response.headers.get('allow')).not.toContain(method);
			}

			await response.body?.cancel();
		}
	} finally {
		server.stop(true);
	}
});

test('a bare handler owns its path and cannot be merged with a method map', () => {
	for (const sources of [
		[
			{ name: 'bare', routes: { '/items': handler } },
			{ name: 'map', routes: { '/items': { POST: handler } } },
		],
		[
			{ name: 'map', routes: { '/items': { POST: handler } } },
			{ name: 'bare', routes: { '/items': handler } },
		],
	]) {
		expect(() => compile(sources)).toThrow('Duplicate route');
	}
});

test('native directory options are copied and frozen, disabled routes have no inventory', () => {
	const directory = { dir: '.', statCache: false };

	const plan = compile([
		{ name: 'native', routes: { '/public/*': directory, '/disabled': false } },
	]);

	directory.dir = '/changed';
	directory.statCache = true;
	expect(plan.routes['/public/*']).toEqual({ dir: '.', statCache: false });
	expect(Object.isFrozen(plan.routes['/public/*'])).toBe(true);
	expect(plan.inventory).toEqual([{ method: '*', path: '/public/*', middleware: [] }]);
	expect(() =>
		compile([
			{ name: 'one', routes: { '/disabled': false } },
			{ name: 'two', routes: { '/disabled': handler } },
		]),
	).toThrow('Cannot merge');
});

test('rejects malformed paths, primitive handlers and non-JSON metadata objects', () => {
	for (const path of ['', '/bad?query', '/bad//path', '/bad/../path']) {
		expect(() => compile([{ name: 'bad', routes: { [path]: handler } }])).toThrow(
			'Invalid route path',
		);
	}

	expect(() => compile([{ name: 'bad', routes: { '/bad': 'bad' } }])).toThrow(
		'Invalid route handler',
	);
	expect(() =>
		compile([
			{
				name: 'bad',
				routes: { '/bad': handler },
				metadata: {
					'/bad': {
						GET: {
							responses: {
								'200': {
									description: 'Bad',
									content: { 'application/json': { schema: new Date() as never } },
								},
							},
						},
					},
				},
			},
		]),
	).toThrow('JSON objects');
	expect(() => getRouteInventory({})).toThrow('not been compiled');
});

test('only a segment-initial colon names a parameter, as Bun routes it', async () => {
	expect(() =>
		compile([
			{ name: 'one', routes: { '/a/:x': handler } },
			{ name: 'two', routes: { '/a/:y': { POST: handler } } },
		]),
	).toThrow('Ambiguous route parameter names: /a/:x (one) and /a/:y (two)');

	const plan = compile([
		{
			name: 'literal',
			routes: {
				'/files:batchGet': () => new Response('batchGet'),
				'/files:batchPut': () => new Response('batchPut'),
			},
		},
	]);

	const server = createWebServer({
		port: 0,
		routes: plan.routes,
		responsePolicy: resolveHttpResponsePolicy({}),
	});

	try {
		for (const name of ['batchGet', 'batchPut']) {
			const response = await fetch(new URL(`/files:${name}`, server.url));

			expect(await response.text()).toBe(name);
		}
	} finally {
		server.stop(true);
	}
});

async function statuses(
	server: { url: URL },
	requests: readonly (readonly [path: string, method: string])[],
): Promise<string[]> {
	const results: string[] = [];

	for (const [path, method] of requests) {
		const response = await fetch(new URL(path, server.url), { method });

		const allow = response.headers.get('allow');

		results.push(`${method} ${path} ${response.status}${allow ? ` (${allow})` : ''}`);
		await response.arrayBuffer();
	}

	return results;
}

const NATIVE_REQUESTS = [
	['/bundle', 'GET'],
	['/bundle', 'HEAD'],
	['/bundle', 'OPTIONS'],
	['/bundle', 'POST'],
	['/bundle', 'PUT'],
	['/bundle', 'DELETE'],
	['/bundle', 'PATCH'],
	['/bundle', 'TRACE'],
	['/file', 'GET'],
	['/file', 'POST'],
	['/file', 'TRACE'],
	['/docs/deployment.md', 'GET'],
	['/docs/deployment.md', 'DELETE'],
] as const;

async function nativeRoutePlan() {
	const { default: index } = await import('../fixtures/native/index.html');

	const file = Bun.file(new URL('../fixtures/native/index.html', import.meta.url));

	const dir = new URL('../../docs', import.meta.url).pathname;

	return {
		index,
		file,
		plan: compile([
			{ name: 'native', routes: { '/bundle': index, '/file': file, '/docs/*': { dir } } },
		]),
	};
}

test('native HTML bundles are listed as GET/HEAD and native Bun files and directories as every method', async () => {
	const { index, file, plan } = await nativeRoutePlan();

	expect(plan.routes['/bundle']).toBe(index);
	expect(plan.routes['/file']).toBe(file);
	expect(plan.inventory).toEqual([
		{ method: 'GET', path: '/bundle', middleware: [] },
		{ method: 'HEAD', path: '/bundle', middleware: [] },
		{ method: '*', path: '/docs/*', middleware: [] },
		{ method: '*', path: '/file', middleware: [] },
	]);
	expect(() =>
		compile([
			{ name: 'bundle', routes: { '/bundle': index } },
			{ name: 'method', routes: { '/bundle': { POST: handler } } },
		]),
	).toThrow('Cannot merge native');
	// Callable conversion leaves native values to the server.
	expect(Object.keys(convertAppRoutesToBunRoutes(plan.routes))).toEqual([]);
});

test('the framework server serves native values as the inventory lists them, in development and production', async () => {
	const { plan } = await nativeRoutePlan();

	for (const production of [false, true]) {
		const server = createWebServer({
			port: 0,
			routes: plan.routes,
			responsePolicy: resolveHttpResponsePolicy({ APP_ENV: production ? 'production' : 'local' }),
		});

		try {
			expect(server.development).toBe(!production);
			expect(await statuses(server, NATIVE_REQUESTS)).toEqual([
				'GET /bundle 200',
				'HEAD /bundle 200',
				// OPTIONS goes to CORS, as on every framework route.
				'OPTIONS /bundle 204',
				...['POST', 'PUT', 'DELETE', 'PATCH', 'TRACE'].map(
					(method) => `${method} /bundle 405 (GET, HEAD, OPTIONS)`,
				),
				'GET /file 200',
				'POST /file 200',
				'TRACE /file 200',
				'GET /docs/deployment.md 200',
				'DELETE /docs/deployment.md 200',
			]);
		} finally {
			server.stop(true);
		}
	}
});

test('Bun alone answers a bare HTML bundle by mode, which is why the framework server guards it', async () => {
	const { plan } = await nativeRoutePlan();

	for (const development of [true, false]) {
		const server = Bun.serve({ port: 0, development, routes: plan.routes as never });

		try {
			expect(
				await statuses(server, [
					['/bundle', 'GET'],
					['/bundle', 'POST'],
				]),
			).toEqual([
				'GET /bundle 200',
				development ? 'POST /bundle 405 (GET, HEAD)' : 'POST /bundle 200',
			]);
		} finally {
			server.stop(true);
		}
	}
});

test('named route maps identify both providers of a duplicate method', () => {
	const handler = () => new Response('ok');

	expect(() =>
		compileMaps(
			{ name: 'auth/routes.ts', routes: { '/users': { GET: handler, POST: handler } } },
			{ name: 'users/routes.ts', routes: { '/users': { GET: handler } } },
		),
	).toThrow('Duplicate route: GET /users (auth/routes.ts and users/routes.ts)');
});
