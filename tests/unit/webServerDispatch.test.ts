import { afterEach, describe, expect, spyOn, test } from 'bun:test';

import { ownedPublicHttpRoute } from '@getstrata/bootstrap/ownedHttpRoute';
import { createWebServer, webServerResource } from '@getstrata/bootstrap/web/server';
import type { Server } from 'bun';

const servers: Server<unknown>[] = [];

function serve(
	options: Omit<Parameters<typeof createWebServer>[0], 'port' | 'native'> & {
		native?: Parameters<typeof createWebServer>[0]['native'];
	},
) {
	const server = createWebServer({
		port: 0,
		...options,
		native: { hostname: '127.0.0.1', ...options.native },
	});

	servers.push(server);

	return server;
}

function get(server: Server<unknown>, path: string): Promise<Response> {
	return fetch(`http://127.0.0.1:${server.port}${path}`);
}

afterEach(async () => {
	await Promise.all(servers.splice(0).map((server) => server.stop(true)));
});

describe('fallback handle dispatch', () => {
	test('owned handle runs onRequest once, and not again after asset admission', async () => {
		const intercepted: string[] = [];

		const server = serve({
			publicDir: './tests/fixtures/__no_public_dir__',
			onRequest: (request) => {
				intercepted.push(new URL(request.url).pathname);
			},
			handle: ownedPublicHttpRoute(
				(request) => new Response(`owned ${new URL(request.url).pathname}`),
				async (request, work) => await work(request),
			),
		});

		expect(await (await get(server, '/page')).text()).toBe('owned /page');
		expect(await (await get(server, '/assets/missing.css')).text()).toBe(
			'owned /assets/missing.css',
		);
		expect(intercepted).toEqual(['/page', '/assets/missing.css']);
	});

	test('plain handle: onRequest may intercept, and a null response becomes the HTML 404', async () => {
		const seen: string[] = [];

		const server = serve({
			publicDir: './tests/fixtures/__no_public_dir__',
			onRequest: (request) => {
				const path = new URL(request.url).pathname;

				seen.push(path);

				return path === '/blocked' ? new Response('blocked', { status: 403 }) : undefined;
			},
			handle: () => null,
		});

		const blocked = await get(server, '/blocked');

		expect(blocked.status).toBe(403);
		expect(await blocked.text()).toBe('blocked');

		const missing = await get(server, '/assets/missing.js');

		expect(missing.status).toBe(404);
		expect(await missing.text()).toContain('Not Found');
		expect(seen).toEqual(['/blocked', '/assets/missing.js']);
	});

	test('enter wraps the fallback handle', async () => {
		const entered: string[] = [];

		const server = serve({
			enter: async (request, work) => {
				entered.push(new URL(request.url).pathname);

				// This entry adapter owns no persistence; the server forwards ports untouched.
				return await work(request, undefined as never);
			},
			handle: () => new Response('entered'),
		});

		expect(await (await get(server, '/x')).text()).toBe('entered');
		expect(entered).toEqual(['/x']);
	});

	test('websocket servers let onRequest intercept and skip it after asset admission', async () => {
		const seen: string[] = [];

		const server = serve({
			publicDir: './tests/fixtures/__no_public_dir__',
			native: { websocket: { message() {} } } as never,
			onRequest: (request) => {
				const path = new URL(request.url).pathname;

				seen.push(path);

				return path === '/blocked' ? new Response('blocked', { status: 403 }) : undefined;
			},
			handle: (request) => new Response(`ws ${new URL(request.url).pathname}`),
		});

		expect((await get(server, '/blocked')).status).toBe(403);
		expect(await (await get(server, '/open')).text()).toBe('ws /open');
		expect(await (await get(server, '/assets/missing.css')).text()).toBe('ws /assets/missing.css');
		expect(seen).toEqual(['/blocked', '/open', '/assets/missing.css']);
	});
});

describe('shutdown admission', () => {
	test('refuses to start while the owner is shutting down', () => {
		expect(() =>
			createWebServer({
				port: 0,
				native: { hostname: '127.0.0.1' },
				lifecycle: { isShuttingDown: true, register: () => () => {} },
			}),
		).toThrow('Cannot start HTTP during shutdown.');
	});

	test('answers 503 without running handlers once shutdown starts', async () => {
		let shuttingDown = false;

		let calls = 0;

		const server = serve({
			lifecycle: {
				get isShuttingDown() {
					return shuttingDown;
				},
				register: () => () => {},
			},
			routes: {
				'/route': () => {
					calls++;

					return new Response('route');
				},
			},
			handle: () => {
				calls++;

				return new Response('handled');
			},
		});

		expect(await (await get(server, '/route')).text()).toBe('route');
		shuttingDown = true;

		for (const path of ['/route', '/other']) {
			const response = await get(server, path);

			expect(response.status).toBe(503);
			expect(await response.json()).toEqual({ error: 'Service Unavailable' });
		}

		expect(calls).toBe(1);
	});
});

describe('native acquisition failure classification', () => {
	async function openWith(
		thrown: unknown,
		native: Record<string, unknown> = { hostname: '127.0.0.1' },
	) {
		const serveSpy = spyOn(Bun, 'serve').mockImplementation(() => {
			throw thrown;
		});

		try {
			return await webServerResource({ port: 0, native: native as never }).open(
				new AbortController().signal,
			);
		} catch (error) {
			return { threw: error };
		} finally {
			serveSpy.mockRestore();
		}
	}

	test('a genuine listen conflict with scalar options is not acquired', async () => {
		const conflict = Object.assign(new Error('in use'), { code: 'EADDRINUSE', syscall: 'listen' });

		expect(await openWith(conflict)).toEqual({
			ok: false,
			error: conflict,
			disposition: 'not-acquired',
		});
	});

	test('symbol-keyed nonscalar options keep the conflict outcome unknown', async () => {
		const conflict = Object.assign(new Error('in use'), { code: 'EADDRINUSE', syscall: 'listen' });

		expect(
			await openWith(conflict, { hostname: '127.0.0.1', [Symbol('extra')]: { nested: true } }),
		).toEqual({ threw: conflict });
	});

	test('non-object and trap-throwing native errors stay unknown', async () => {
		const trapped = new Proxy(new Error('proxied'), {
			getOwnPropertyDescriptor() {
				throw new Error('trap');
			},
		});

		for (const thrown of ['native string failure', trapped]) {
			expect(await openWith(thrown)).toEqual({ threw: thrown });
		}
	});
});
