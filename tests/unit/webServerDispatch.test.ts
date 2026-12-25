import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ownedPublicHttpRoute } from '@getstrata/bootstrap/ownedHttpRoute';
import { createWebServer, webServerResource } from '@getstrata/bootstrap/web/server';
import { createWebErrorView } from '@getstrata/core/view/webErrorView';
import type { BunRequest, Server } from 'bun';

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

test('adding a transport request ID preserves status and distinct cookies without mutating the source', async () => {
	const source = new Response('created', { status: 201, headers: { 'X-Handler': 'raw' } });

	source.headers.append('Set-Cookie', 'a=one; Path=/');
	source.headers.append('Set-Cookie', 'b=two; Path=/');
	const server = serve({ routes: { '/raw': { GET: () => source } } });

	const response = await get(server, '/raw');

	expect(response.status).toBe(201);
	expect(await response.text()).toBe('created');
	expect(response.headers.get('x-request-id')).toBeTruthy();
	expect(response.headers.get('x-handler')).toBe('raw');
	expect(response.headers.getSetCookie()).toEqual(['a=one; Path=/', 'b=two; Path=/']);
	expect(source.headers.has('x-request-id')).toBe(false);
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
			expect(response.headers.get('retry-after')).toBe('1');
			expect(await response.json()).toEqual({
				code: 'service_unavailable',
				error: 'Service Unavailable',
			});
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

test('registered callback admission preserves native request metadata through body cloning', async () => {
	const events: string[] = [];

	const server = serve({
		onRequest(request) {
			const path = new URL(request.url).pathname;

			events.push(`admit ${path}`);

			if (path.endsWith('/disabled')) {
				return new Response('disabled', { status: 403 });
			}
		},
		routes: {
			'/entries/:id': {
				async POST(request: BunRequest<'/entries/:id'>) {
					events.push(`handler ${request.params.id}`);
					const clone = request.clone().clone();

					expect(clone.cookies).toBe(request.cookies);
					expect(clone.params).toBe(request.params);

					return Response.json({
						id: clone.params.id,
						display: clone.cookies.get('display'),
						text: await clone.text(),
					});
				},
			},
		},
	});

	const send = (path: string) =>
		fetch(new URL(path, server.url), {
			method: 'POST',
			headers: { cookie: 'display=compact', 'x-request-id': 'entry-request' },
			body: 'entry draft',
		});

	const accepted = await send('/entries/12');

	expect(accepted.status).toBe(200);
	expect(await accepted.json()).toEqual({ id: '12', display: 'compact', text: 'entry draft' });
	const refused = await send('/entries/disabled');

	expect(refused.status).toBe(403);
	expect(refused.headers.get('x-request-id')).toBe('entry-request');
	expect(await refused.text()).toBe('disabled');
	expect(events).toEqual(['admit /entries/12', 'handler 12', 'admit /entries/disabled']);
});

test('public file fallback applies the admission response and only serves file reads', async () => {
	const root = await mkdtemp(join(tmpdir(), 'strata-public-admission-'));

	const events: string[] = [];

	try {
		await writeFile(join(root, 'robots.txt'), 'User-agent: *\n');
		const server = serve({
			publicDir: root,
			onRequest(request) {
				events.push(`admit ${request.method}`);

				if (request.headers.has('x-maintenance')) {
					return new Response('maintenance', { status: 503 });
				}
			},
			async respond(_request, work) {
				const response = await work();

				response.headers.set('x-public-policy', 'applied');

				return response;
			},
			handle(request) {
				events.push(`fallback ${request.method}`);

				return new Response('fallback', { status: 202 });
			},
		});

		const url = new URL('/robots.txt', server.url);

		const read = await fetch(url);

		expect(read.status).toBe(200);
		expect(read.headers.get('x-public-policy')).toBe('applied');
		expect(await read.text()).toBe('User-agent: *\n');
		const blocked = await fetch(url, { headers: { 'x-maintenance': '1' } });

		expect(blocked.status).toBe(503);
		expect(blocked.headers.get('x-public-policy')).toBe('applied');
		expect(await blocked.text()).toBe('maintenance');
		const write = await fetch(url, { method: 'POST' });

		expect(write.status).toBe(202);
		expect(await write.text()).toBe('fallback');
		expect(events).toEqual(['admit GET', 'admit GET', 'admit POST', 'fallback POST']);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test('rejects native options reserved for framework dispatch before Bun binds', () => {
	const listen = spyOn(Bun, 'serve');

	try {
		for (const field of ['fetch', 'routes', 'port', 'unix']) {
			const native = { hostname: '127.0.0.1', [field]: undefined };

			expect(() => createWebServer({ port: 0, native })).toThrow(
				`native.${field} is owned by createWebServer.`,
			);
		}

		expect(listen).not.toHaveBeenCalled();
	} finally {
		listen.mockRestore();
	}
});

test.each([0, 256])(
	'native dispatch with %i registered routes refuses relative request metadata',
	async (size) => {
		const nativeServe = Bun.serve;

		let dispatch: Bun.Serve.Options<unknown>['fetch'];

		const listen = spyOn(Bun, 'serve').mockImplementation((options) => {
			dispatch = options.fetch;

			return nativeServe(options);
		});

		const calls: string[] = [];

		try {
			const server = serve({
				routes: Object.fromEntries(
					Array.from({ length: size }, (_, i) => [
						`/entries/${i}`,
						() => {
							calls.push('route');

							return new Response('route');
						},
					]),
				),
				onRequest() {
					calls.push('admission');
				},
				handle() {
					calls.push('application');

					return new Response('allowed');
				},
			});

			const request = new Request(new URL('/entries/0', server.url).href, {
				headers: { 'x-request-id': 'relative-metadata' },
			});

			// Capture the framework callback so the fixture can represent native metadata without a wire request.
			Object.defineProperty(request, 'url', { value: '/entries/0' });
			const denied = await dispatch?.call(server, request, server);

			if (!(denied instanceof Response)) {
				throw new Error('Expected the fallback to present a response.');
			}

			expect(denied.status).toBe(400);
			expect(denied.headers.get('cache-control')).toBe('no-store');
			expect(denied.headers.get('x-request-id')).toBe('relative-metadata');
			expect(await denied.json()).toEqual({ code: 'bad_request', error: 'Bad Request' });
			expect(calls).toEqual([]);
			expect(await (await get(server, '/entries/0')).text()).toBe(size ? 'route' : 'allowed');
			expect(calls).toEqual(['admission', size ? 'route' : 'application']);
		} finally {
			listen.mockRestore();
		}
	},
);

test('a supplied error view renders HTML for an unmatched path with default settings', async () => {
	const rendered: Array<{ status: number; path: string }> = [];

	const server = serve({
		errorView: createWebErrorView({
			render({ status, request }) {
				if (!request) {
					throw new Error('Expected request context for the renderer.');
				}

				rendered.push({ status, path: new URL(request.url).pathname });

				return '<h1>Custom missing page</h1>';
			},
		}),
	});

	const response = await get(server, '/unlisted');

	expect(response.status).toBe(404);
	expect(response.headers.get('cache-control')).toBe('no-store');
	expect(response.headers.get('content-type')).toContain('text/html');
	expect(await response.text()).toBe('<h1>Custom missing page</h1>');
	expect(rendered).toEqual([{ status: 404, path: '/unlisted' }]);
});

test('unmatched browser pages with a cookie render through the missing page hook', async () => {
	const seen: string[] = [];

	const server = serve({
		missingPage: async (request, handler) => {
			seen.push(new URL(request.url).pathname);
			const response = await handler(request);

			response.headers.set('x-missing-page', 'yes');

			return response;
		},
	});

	const visit = (path: string, init: BunFetchRequestInit) =>
		fetch(`http://127.0.0.1:${server.port}${path}`, init);

	const browser = { accept: 'text/html', cookie: 'session=1' };

	const page = await visit('/nowhere', { headers: browser });

	expect(page.status).toBe(404);
	expect(page.headers.get('x-missing-page')).toBe('yes');

	const others: BunFetchRequestInit[] = [
		{ headers: { accept: 'text/html' } },
		{ headers: { cookie: 'session=1' } },
		{ headers: browser, method: 'POST' },
	];

	for (const init of others) {
		const plain = await visit('/other', init);

		expect(plain.status).toBe(404);
		expect(plain.headers.has('x-missing-page')).toBe(false);
	}

	expect(seen).toEqual(['/nowhere']);
});
