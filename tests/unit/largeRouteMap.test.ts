import { expect, test } from 'bun:test';
import { connect } from 'node:net';

import { writeRouteRecord } from '../../src/bootstrap/routeRecord';
import { inProcess, serve } from '../helpers/openServer';
import { record } from '../helpers/routeRules';

test('a server and socket-free dispatch of a large route table agree on precedence, parameters and methods', async () => {
	const literal = () => new Response('literal');

	const echo = (request: Request) => Response.json(Reflect.get(request, 'params'));

	const routes = {
		...Object.fromEntries(
			Array.from({ length: 1000 }, (_, i) => ['/catalog/r' + i + '/:id', { GET: echo }]),
		),
		'/catalog/r7/static': literal,
		'/catalog/:store/detail': echo,
		'/catalog/:region/:item/stock': echo,
		'/catalog/*': () => new Response('fallback'),
		'/files/:id': echo,
		'/files/known/details': literal,
		'/files/:user/other': echo,
	};

	const server = serve({ port: 0, hostname: '127.0.0.1', routes });

	const direct = inProcess({ env: {}, routes });

	try {
		for (const send of [(req: Request) => fetch(req), direct]) {
			const get = (path: string, method = 'GET') =>
				send(new Request(new URL(path, server.url).href, { method }));

			expect(await (await get('/catalog/r7/static')).text()).toBe('literal');
			expect(await (await get('/catalog/r999/a%2Fb?lang=en')).json()).toEqual({ id: 'a/b' });
			expect(await (await get('/catalog/r7/detail')).json()).toEqual({ id: 'detail' });
			expect(await (await get('/catalog/other/detail')).json()).toEqual({ store: 'other' });
			expect(await (await get('/catalog/r2/tool/stock')).json()).toEqual({
				region: 'r2',
				item: 'tool',
			});
			expect(await (await get('/files/known/other')).json()).toEqual({ user: 'known' });
			expect((await get('/catalog/r6/1', 'PATCH')).status).toBe(405);
			expect((await get('/catalog/r6/1', 'HEAD')).body).toBeNull();
			expect(await (await get('/catalog/r1/')).text()).toBe('fallback');
			expect((await get('/files/%XX')).status).toBe(400);
			expect((await get('/nothing')).status).toBe(404);
		}
	} finally {
		await direct.drain();
		await server.stop(true);
	}
});

/** The status of a request line written to the socket as it is: `fetch` would tidy the path. */
function statusOf(port: number, path: string): Promise<number> {
	return new Promise((resolve, reject) => {
		const socket = connect(port, '127.0.0.1', () =>
			socket.write(`GET ${path} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n`),
		);

		let head = '';

		socket.on('data', (data) => {
			head += data.toString();
		});
		socket.on('end', () => resolve(Number(head.slice(9, 12))));
		socket.on('error', reject);
	});
}

test('a server matches the path as it was sent, with a few routes and with many', async () => {
	const echo = (request: Request) => Response.json(Reflect.get(request, 'params'));

	// The path, the status of a server and the status in process. A `Request` normalises its URL,
	// so in process the normalised path is the only one there is.
	const table = [
		['/items/a%2Fb', 200, 200],
		['/items/%5C', 200, 200],
		['/items/%E0', 400, 400],
		['/items/%zz', 400, 400],
		['/items/%25zz', 200, 200],
		['/items/%EF%BF%BD', 200, 200],
		['/items/%E0?page=%31', 400, 400],
		['/items/one?bad=%E0', 200, 200],
		['/pair/a/%E0', 400, 400],
		// The path in process is `/pair/`.
		['/pair/%E0/%2e%2e', 400, 404],
		['/pair/%zz/%2e%2e', 400, 404],
		['/tail/a/%E0', 200, 200],
		['/tail/%E0/x', 400, 400],
		['/nothing/%E0', 404, 404],
		['//items/one', 404, 404],
		['/items//one', 404, 404],
		['/items\\one', 404, 200],
		['/items/./one', 404, 200],
		['/nope/../items/one', 404, 200],
		['/nope/%2e%2E/items/one', 404, 200],
		['/items/%2e', 200, 404],
		['/tail/a/../b', 200, 404],
	] as const;

	for (const size of [10, 300]) {
		const routes = {
			'/items/:id': echo,
			'/pair/:left/:right': echo,
			'/tail/:id/*': echo,
			...Object.fromEntries(Array.from({ length: size - 3 }, (_, i) => [`/f/${i}`, echo])),
		};

		const server = serve({ port: 0, hostname: '127.0.0.1', routes });

		const direct = inProcess({ env: {}, routes });

		try {
			for (const [path, sent, normalised] of table) {
				const inside = await direct(new Request(`http://127.0.0.1${path}`));

				expect([size, path, await statusOf(server.port ?? 0, path), inside.status]).toEqual([
					size,
					path,
					sent,
					normalised,
				]);
			}
		} finally {
			await direct.drain();
			await server.stop(true);
		}
	}
});

test('a parameter that does not decode is refused in the shape of its route', async () => {
	const routed = (surface: 'api' | 'web') => {
		const handler = () => new Response('reached');

		writeRouteRecord(handler, record({ surface }));

		return handler;
	};

	const server = serve({ routes: { '/things/:id': routed('api'), '/pages/:id': routed('web') } });

	try {
		for (const [path, type] of [
			['things', 'application/json'],
			['pages', 'text/html'],
		]) {
			const response = await fetch(new URL(`/${path}/%E0`, server.url));

			expect([response.status, response.headers.get('content-type')?.split(';')[0]]).toEqual([
				400,
				type,
			]);
		}
	} finally {
		await server.stop(true);
	}
});
