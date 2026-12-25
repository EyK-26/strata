import { expect, test } from 'bun:test';

import { createInProcessHandler, createWebServer } from '@getstrata/bootstrap/web/server';

const environment = { APP_ENV: 'test', APP_DEBUG: 'false' };

test('in-process routing shares native method, parameter, priority and preflight behavior', async () => {
	const routes = {
		'/items/static': { GET: () => Response.json({ selected: 'static' }) },
		'/items/:id': {
			GET: (request: Request & { params: Record<string, string> }) =>
				Response.json({ selected: request.params.id }),
		},
		'/wild/*': () => new Response('wild'),
	};

	const handle = createInProcessHandler({ routes, environment });

	const server = createWebServer({
		routes,
		env: environment,
		port: 0,
		native: { hostname: '127.0.0.1' },
	});

	try {
		for (const [path, method] of [
			['/items/static', 'GET'],
			['/items/a%20b', 'GET'],
			['/items/7', 'POST'],
			['/items/7', 'HEAD'],
			['/items/7', 'OPTIONS'],
			['/wild/nested/path', 'GET'],
			['/missing', 'HEAD'],
		] as const) {
			const direct = await handle(new Request(`http://test.local${path}`, { method }));

			const native = await fetch(new URL(path, server.url), { method });

			expect(direct.status).toBe(native.status);
			expect(direct.headers.get('allow')).toBe(native.headers.get('allow'));
			expect(await direct.text()).toBe(await native.text());
		}

		expect((await handle(new Request('http://test.local/missing'))).status).toBe(404);
		expect((await handle(new Request('http://test.local/items/%GG'))).status).toBe(400);
	} finally {
		await server.stop(true);
		await handle.drain();
	}
});

test('transports an in-process request cannot serve fail explicitly', async () => {
	expect(() =>
		createInProcessHandler({ environment, routes: { '/assets/*': { dir: '/tmp' } } }),
	).toThrow('native asset');
	expect(() =>
		createInProcessHandler({
			environment,
			routes: { '/optional/:id?': () => new Response('invalid') },
		}),
	).toThrow('Invalid route path: /optional/:id? (routes)');
	expect(() =>
		createInProcessHandler({
			environment,
			routes: { '/optional/(id)': () => new Response('invalid') },
		}),
	).toThrow('Unsupported in-process route pattern');
	const handle = createInProcessHandler({
		environment,
		routes: { '/native': (_request: Request, _server: unknown) => new Response('bad') },
	});

	await expect(handle(new Request('http://test.local/native'))).rejects.toThrow('native server');
	await handle.drain();
});
