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
	[new Response(), 'Invalid route method map or native route declaration'],
	[{ GET: new Response() }, 'Invalid route handler: GET'],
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
		const seen: Request[] = [];

		const routes = compileMap({
			'/bare': (received: Request) => {
				seen.push(received);

				return new Response('bare');
			},
			'/fallback/*': () => new Response('fallback', { status: 404 }),
		});

		expect(await (await routeHandler(routes, '/bare')(request())).text()).toBe('bare');
		expect(seen).toEqual([request()]);
		expect((await routeHandler(routes, '/bare', 'HEAD')(request())).status).toBe(200);
		expect(() => routeHandler(routes, '/bare', 'POST')).toThrow('No POST handler for route /bare');
		expect((await routeHandler(routes, '/fallback/*', 'DELETE')(request())).status).toBe(404);
	});

	test('reads the handler of each method of a method map', async () => {
		const routes = compileMap({
			'/items': {
				GET: () => new Response('list'),
				POST: () => new Response('created', { status: 201 }),
			},
		});

		expect(await (await routeHandler(routes, '/items')(request())).text()).toBe('list');
		expect((await routeHandler(routes, '/items', 'POST')(request())).status).toBe(201);
		expect(() => routeHandler(routes, '/items', 'PUT')).toThrow('No PUT handler for route /items');
	});

	test('refuses absent paths, native values and disabled routes', async () => {
		const file = Bun.file(new URL('../fixtures/native/index.html', import.meta.url));

		const routes = compileMap({
			'/file': file,
			'/disabled': false,
		});

		for (const path of ['/missing', '/file', '/disabled', 'toString']) {
			expect(() => routeHandler(routes, path)).toThrow(`No GET handler for route ${path}`);
		}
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
