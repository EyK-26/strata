import { describe, expect, test } from 'bun:test';

import { compileMap } from '../helpers/compileRoutes';
import { routeHandler } from '../helpers/routeHandler';

const handler = () => new Response('ok');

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

describe('compiled route maps', () => {
	test('rejects each invalid value, naming the path and the source', () => {
		for (const [value, message] of INVALID_VALUES) {
			expect(() => compileMap({ '/items/*': value })).toThrow(message);
			expect(() => compileMap({ '/items/*': value })).toThrow('/items/* (routes)');
		}
	});
});

describe('routeHandler', () => {
	const request = (path = '/') => new Request(`http://local.test${path}`);

	test('reads a bare handler for GET and HEAD, and for every method on a wildcard path', async () => {
		const seen: unknown[][] = [];

		const routes = compileMap({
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
		const routes = compileMap({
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
		const file = Bun.file(new URL('../fixtures/native/index.html', import.meta.url));

		const routes = compileMap({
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
		const routes = compileMap({
			'/throws': () => {
				throw new Error('handler failed');
			},
		});

		const served = routeHandler(routes, '/throws');

		await expect(served(request())).rejects.toThrow('handler failed');
	});
});
