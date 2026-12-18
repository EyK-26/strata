import { describe, expect, test } from 'bun:test';

import { ServiceContainer } from '../../src/bootstrap/contracts';
import { createHttpKernel } from '../../src/bootstrap/httpKernel';
import { compileRoutePlan, getRouteInventory } from '../../src/bootstrap/routeCompiler';
import { publishRoutePlan } from '../../src/bootstrap/routeMetadata';
import { compileRouteMap, composeRouteMaps } from '../../src/bootstrap/routePlan';
import { routeHandler } from '../../src/bootstrap/testing';

import { createMockDependencies } from './testHelpers';

const handler = () => new Response('ok');

const kernel = () => createHttpKernel(createMockDependencies(new ServiceContainer()));

const METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'];

/** One value per input class the route compiler rejects, with the error it reports. */
const INVALID_VALUES: readonly (readonly [unknown, string])[] = [
	[7, 'Invalid route handler'],
	['handler', 'Invalid route handler'],
	[null, 'Invalid route handler'],
	[[handler], 'Invalid route handler'],
	[new Date(), 'Invalid route method map or native route declaration'],
	[new Map(), 'Invalid route method map or native route declaration'],
	[{}, 'Invalid route method map or native route declaration'],
	[{ GET: 7 }, 'Invalid route handler: GET'],
	[{ GET: handler, POST: 'invalid' }, 'Invalid route handler: POST'],
	[{ BANANA: handler }, 'Unsupported route method: BANANA'],
	[{ TRACE: handler }, 'Unsupported route method: TRACE'],
	[{ get: handler, GET: handler }, 'Duplicate route method: GET'],
	[{ dir: '.', invalid: true }, 'Invalid route method map or native route declaration'],
	[{ dir: '' }, 'Invalid route method map or native route declaration'],
];

describe('kernel.routes', () => {
	test('wraps executable entries and keeps native values and disabled routes', async () => {
		const { default: bundle } = await import('../../index.html');

		const file = Bun.file(new URL('../../index.html', import.meta.url));

		const directory = { dir: '.', statCache: false };

		const routes = kernel().routes({
			'/static': new Response('static'),
			'/bare': handler,
			'/methods': { GET: handler, POST: new Response('posted') },
			'/bundle': bundle,
			'/file': file,
			'/public/*': directory,
			'/disabled': false,
		});

		const statics = routes['/static'];

		expect(Object.keys(statics ?? {})).toEqual(METHODS);
		expect(Object.values(statics ?? {}).every((entry) => typeof entry === 'function')).toBe(true);
		expect(typeof routes['/bare']).toBe('function');
		expect<unknown>(routes['/bare']).not.toBe(handler);
		expect(Object.keys(routes['/methods'] ?? {})).toEqual(['GET', 'POST']);
		expect(
			Object.values(routes['/methods'] ?? {}).every((entry) => typeof entry === 'function'),
		).toBe(true);
		expect<unknown>(routes['/bundle']).toBe(bundle);
		expect<unknown>(routes['/file']).toBe(file);
		expect(routes['/public/*']).toEqual(directory);
		expect(routes['/disabled']).toBe(false);
		expect(Object.keys(compileRouteMap(routes))).toEqual(Object.keys(routes));
	});

	test('normalizes method names as the route compiler does', () => {
		const routes = kernel().routes({ '/items': { get: handler, post: handler } as never });

		expect(Object.keys(routes['/items'] ?? {})).toEqual(['GET', 'POST']);
	});

	test('rejects each invalid entry before wrapping, as the compiler would', () => {
		for (const [value, message] of INVALID_VALUES) {
			// A JavaScript caller can pass any value; the declaration type would reject these.
			const routes = { '/items/*': value } as never;

			expect(() => kernel().routes(routes)).toThrow(message);
			expect(() => compileRouteMap(routes)).toThrow(message);
		}
	});

	test('reads an already compiled map without classifying its values again', () => {
		let classifications = 0;

		const bundle = {
			get [Symbol.toStringTag]() {
				classifications++;

				return 'HTMLBundle';
			},
		};

		const compiled = compileRoutePlan([{ name: 'bundle', routes: { '/bundle': bundle } }]).routes;

		expect(classifications).toBe(1);

		const wrapped = kernel().routes(compiled);

		expect(classifications).toBe(1);
		expect<unknown>(wrapped['/bundle']).toBe(bundle);
	});
});

describe('compiled route maps', () => {
	test('recompiling or composing a single compiled map returns it unchanged', () => {
		const compiled = compileRouteMap({ '/items': { GET: handler } });

		expect(compileRouteMap(compiled)).toBe(compiled);
		expect(compileRoutePlan([{ name: 'compiled', routes: compiled }]).routes).toBe(compiled);
		expect(composeRouteMaps(compiled, { '/other': handler })).toEqual({
			'/items': { GET: handler },
			'/other': handler,
		});
	});

	test('an index copied onto another map does not vouch for its values', () => {
		const compiled = compileRouteMap({ '/items': { GET: handler } });

		const inventoryKey = Symbol.for('@getstrata/owned-route-inventory');

		const forged: Record<string, unknown> = { '/items': 42 };

		Object.defineProperty(forged, inventoryKey, {
			value: Object.getOwnPropertyDescriptor(compiled, inventoryKey)?.value,
		});

		expect(() => getRouteInventory(forged)).toThrow('not been compiled');
		expect(() => compileRoutePlan([{ name: 'forged', routes: forged }])).toThrow(
			'Invalid route handler: /items (forged)',
		);
		expect(() => kernel().routes(forged as never)).toThrow('Invalid route handler: /items');
	});

	test('a published map carries its own index', () => {
		const plan = compileRoutePlan([{ name: 'items', routes: { '/items': { GET: handler } } }]);

		const published = publishRoutePlan(plan, { ...plan.routes });

		expect(published).not.toBe(plan.routes);
		expect(getRouteInventory(published)).toBe(plan.inventory);
		expect(compileRouteMap(published)).toBe(published);
	});
});

describe('routeHandler', () => {
	const request = (path = '/') => new Request(`http://local.test${path}`);

	test('reads a bare handler for GET and HEAD, and for every method on a wildcard path', async () => {
		const seen: unknown[][] = [];

		const routes = compileRouteMap({
			'/bare': (...args: unknown[]) => {
				seen.push(args);

				return new Response('bare');
			},
			'/fallback/*': () => new Response('fallback', { status: 404 }),
		});

		expect(await (await routeHandler(routes, '/bare')(request(), 'server')).text()).toBe('bare');
		expect(seen).toEqual([[request(), 'server']]);
		expect((await routeHandler(routes, '/bare', 'HEAD')(request())).status).toBe(200);
		expect(() => routeHandler(routes, '/bare', 'POST')).toThrow('No POST handler for route /bare');
		expect((await routeHandler(routes, '/fallback/*', 'DELETE')(request())).status).toBe(404);
	});

	test('reads method handlers and serves a fresh copy of a static response per call', async () => {
		const routes = compileRouteMap({
			'/items': {
				GET: () => new Response('list'),
				POST: new Response('created', { status: 201, headers: { 'x-static': 'yes' } }),
			},
			'/static': new Response('static', { status: 202 }),
		});

		expect(await (await routeHandler(routes, '/items')(request())).text()).toBe('list');

		const created = routeHandler(routes, '/items', 'POST');

		for (let call = 0; call < 2; call++) {
			const response = await created(request());

			expect(response.status).toBe(201);
			expect(response.headers.get('x-static')).toBe('yes');
			expect(await response.text()).toBe('created');
		}

		expect(() => routeHandler(routes, '/items', 'PUT')).toThrow('No PUT handler for route /items');
		expect((await routeHandler(routes, '/static', 'PATCH')(request())).status).toBe(202);
		// A declaration map's bare static response is read the same way.
		expect(
			await (await routeHandler({ '/raw': new Response('raw') }, '/raw', 'PUT')(request())).text(),
		).toBe('raw');
	});

	test('refuses absent paths, native values, disabled routes and handlers without a response', async () => {
		const file = Bun.file(new URL('../../index.html', import.meta.url));

		const routes = compileRouteMap({
			'/file': file,
			'/disabled': false,
			'/upgrade': () => undefined,
		});

		for (const path of ['/missing', '/file', '/disabled', 'toString']) {
			expect(() => routeHandler(routes, path)).toThrow(`No GET handler for route ${path}`);
		}

		await expect(routeHandler(routes, '/upgrade')(request())).rejects.toThrow(
			'The GET handler for route /upgrade returned no Response',
		);
	});

	test('reports a thrown handler error as a rejection', async () => {
		const routes = compileRouteMap({
			'/throws': () => {
				throw new Error('handler failed');
			},
		});

		const served = routeHandler(routes, '/throws');

		await expect(served(request())).rejects.toThrow('handler failed');
	});
});
