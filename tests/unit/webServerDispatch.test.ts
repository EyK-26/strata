import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { BunRequest, Server } from 'bun';

import { webServerResource } from '#bootstrap/web/server';
import { createWebErrorView } from '#core/view/webErrorView';

import { openServer, serve, type ServeOptions, serverOptions } from '../helpers/openServer';

const servers: Server<unknown>[] = [];

function started(options: ServeOptions = {}) {
	const server = serve(options);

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
	const server = started({ routes: { '/raw': { GET: () => source } } });

	const response = await get(server, '/raw');

	expect(response.status).toBe(201);
	expect(await response.text()).toBe('created');
	expect(response.headers.get('x-request-id')).toBeTruthy();
	expect(response.headers.get('x-handler')).toBe('raw');
	expect(response.headers.getSetCookie()).toEqual(['a=one; Path=/', 'b=two; Path=/']);
	expect(source.headers.has('x-request-id')).toBe(false);
});

describe('shutdown admission', () => {
	test('answers 503 without running handlers once the server is stopping', async () => {
		let calls = 0;

		const release = Promise.withResolvers<void>();

		const entered = Promise.withResolvers<void>();

		const answer = () => {
			calls++;

			return new Response('handled');
		};

		const web = openServer({
			env: { FRONTEND_MODE: 'api' },
			routes: {
				'/route': answer,
				'/slow': async () => {
					entered.resolve();
					await release.promise;

					return new Response('slow');
				},
				'/*': answer,
			},
		});

		servers.push(web.server);

		const agent = new AbortController();

		const slow = get(web.server, '/slow');

		await entered.promise;

		// Held open, so that the socket still takes requests while the server is stopping.
		const stop = spyOn(web.server, 'stop').mockImplementation(async () => {});

		try {
			web.stop({ signal: agent.signal, reason: 'test' });

			for (const path of ['/route', '/other']) {
				const response = await get(web.server, path);

				expect(response.status).toBe(503);
				expect(response.headers.get('retry-after')).toBe('1');
				expect(await response.json()).toEqual({
					code: 'service_unavailable',
					error: 'Service Unavailable',
				});
			}

			expect(calls).toBe(0);
		} finally {
			stop.mockRestore();
			release.resolve();
			await (await slow).text();
		}
	});
});

describe('native acquisition failure classification', () => {
	async function openWith(thrown: unknown) {
		const serveSpy = spyOn(Bun, 'serve').mockImplementation(() => {
			throw thrown;
		});

		try {
			return await webServerResource(serverOptions()).open(new AbortController().signal);
		} catch (error) {
			return { threw: error };
		} finally {
			serveSpy.mockRestore();
		}
	}

	test('a genuine listen conflict is not acquired', async () => {
		const conflict = Object.assign(new Error('in use'), { code: 'EADDRINUSE', syscall: 'listen' });

		expect(await openWith(conflict)).toEqual({
			ok: false,
			error: conflict,
			disposition: 'not-acquired',
		});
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

test('a route keeps the native request metadata through body cloning', async () => {
	const events: string[] = [];

	const server = started({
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
	expect(events).toEqual(['handler 12']);
});

test('a public file is served through the response policy, and only to a read', async () => {
	const root = await mkdtemp(join(tmpdir(), 'strata-public-admission-'));

	try {
		await writeFile(join(root, 'robots.txt'), 'User-agent: *\n');
		const server = started({
			publicDirectory: root,
			async respond(_request, work) {
				const response = await work();

				response.headers.set('x-public-policy', 'applied');

				return response;
			},
		});

		const url = new URL('/robots.txt', server.url);

		const read = await fetch(url);

		expect(read.status).toBe(200);
		expect(read.headers.get('x-public-policy')).toBe('applied');
		expect(await read.text()).toBe('User-agent: *\n');
		const write = await fetch(url, { method: 'POST' });

		expect(write.status).toBe(404);
		expect(write.headers.get('x-public-policy')).toBe('applied');
		await write.text();
	} finally {
		await rm(root, { recursive: true, force: true });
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
			const server = started({
				routes: {
					...Object.fromEntries(
						Array.from({ length: size }, (_, i) => [
							`/entries/${i}`,
							() => {
								calls.push('route');

								return new Response('route');
							},
						]),
					),
					'/*': () => {
						calls.push('application');

						return new Response('allowed');
					},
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
			expect(calls).toEqual([size ? 'route' : 'application']);
		} finally {
			listen.mockRestore();
		}
	},
);

test('a supplied error view renders HTML for an unmatched path with default settings', async () => {
	const rendered: Array<{ status: number; path: string }> = [];

	const server = started({
		errorView: createWebErrorView(({ status, request }) => {
			if (!request) {
				throw new Error('Expected request context for the renderer.');
			}

			rendered.push({ status, path: new URL(request.url).pathname });

			return '<h1>Custom missing page</h1>';
		}),
	});

	const response = await get(server, '/unlisted');

	expect(response.status).toBe(404);
	expect(response.headers.get('cache-control')).toBe('no-store');
	expect(response.headers.get('content-type')).toContain('text/html');
	expect(await response.text()).toBe('<h1>Custom missing page</h1>');
	expect(rendered).toEqual([{ status: 404, path: '/unlisted' }]);
});

test('a visitor with a cookie gets no page where the application answers JSON', async () => {
	const headers = { accept: 'text/html', cookie: 'session=1' };

	for (const [mode, path] of [
		['api', '/nowhere'],
		['react', '/api/nowhere'],
	] as const) {
		const server = started({
			env: { FRONTEND_MODE: mode },
			missingPage: async () => new Response('a page', { status: 404 }),
		});

		const visit = async (init: RequestInit) => {
			const response = await fetch(`http://127.0.0.1:${server.port}${path}`, init);

			return [response.status, await response.json()];
		};

		const visited = await visit({ headers });

		expect(visited).toEqual([404, expect.objectContaining({ error: 'Not Found' })]);
		expect(visited).toEqual(await visit({ headers: { accept: 'text/html' } }));
	}
});

test('unmatched browser pages with a cookie render through the missing page hook', async () => {
	const seen: string[] = [];

	const server = started({
		missingPage: async (request) => {
			seen.push(new URL(request.url).pathname);

			return new Response('missing', { status: 404, headers: { 'x-missing-page': 'yes' } });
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
