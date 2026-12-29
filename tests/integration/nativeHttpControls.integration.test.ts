import { describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { resolveHttpResponsePolicy } from '#bootstrap/httpResponsePolicy';
import { composeMiddleware } from '#core/http/middleware';
import { currentRequestMeta } from '#core/http/requestMetaContext';

import { bodyLimit } from '../helpers/bodyLimit';
import { bunRoutes, serve } from '../helpers/openServer';

function streamed(value: string) {
	return new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(new TextEncoder().encode(value));
			controller.close();
		},
	});
}

/** A logger that keeps the status of each completed request. */
function completions(statuses: unknown[]) {
	return {
		debug() {},
		warn() {},
		error() {},
		info(message: string, context?: Record<string, unknown>) {
			if (message === 'HTTP request completed') {
				statuses.push(context?.status);
			}
		},
	};
}

function uploadServer() {
	const statuses: unknown[] = [];

	const server = serve({
		env: { MAX_REQUEST_BODY_BYTES: '1024' },
		logger: completions(statuses),
		routes: {
			'/upload': { POST: async (request: Request) => new Response(await request.text()) },
		},
	});

	return { server, statuses };
}

describe('native HTTP controls and streaming consumption limits', () => {
	test('unparseable native URL metadata is refused before callbacks, routing and middleware', async () => {
		let handlers = 0;

		const publicDir = await mkdtemp(join(tmpdir(), 'strata-http-admission-'));

		await mkdir(join(publicDir, 'assets'));
		await Bun.write(join(publicDir, 'assets', 'never-read'), 'asset');
		const server = serve({
			port: 0,
			publicDirectory: publicDir,
			hostname: '127.0.0.1',
			routes: {
				'/form': {
					GET: () => {
						handlers++;

						return new Response('ok');
					},
				},
				'/forms/:id': () => {
					handlers++;

					return new Response('ok');
				},
				'/*': () => {
					handlers++;

					return new Response('fallback');
				},
			},
		});

		try {
			for (const [method, path] of [
				['GET', '/form'],
				['OPTIONS', '/form'],
				['GET', '/forms/%25'],
				['GET', '/forms/%E0'],
				['GET', '/fallback'],
				['GET', '/assets/never-read'],
			] as const) {
				const response = await fetch(new URL(path, server.url), {
					method,
					headers: { Host: 'user@forms.example.test' },
				});

				expect(response.status).toBe(400);
				expect(response.headers.getSetCookie()).toHaveLength(0);
				expect(response.headers.get('cache-control')).toBe('no-store');
			}

			expect(handlers).toBe(0);
			expect((await fetch(new URL('/form', server.url))).status).toBe(200);
			expect(handlers).toBe(1);
		} finally {
			await server.stop(true);
			await rm(publicDir, { recursive: true, force: true });
		}
	});

	test('a route parameter, a synthesized preflight and a public asset are each answered', async () => {
		const publicDir = await mkdtemp(join(tmpdir(), 'strata-http-'));

		await mkdir(join(publicDir, 'assets'));
		await Bun.write(join(publicDir, 'assets', 'test.txt'), 'asset');
		let handlers = 0;

		const server = serve({
			publicDirectory: publicDir,
			routes: {
				'/things/:id': {
					POST: (request: Request) => {
						handlers++;

						return Response.json({
							template: currentRequestMeta().routeTemplate,
							id: Reflect.get(request, 'params').id,
						});
					},
				},
			},
		});

		try {
			const base = server.url;

			expect(await (await fetch(new URL('/things/12', base), { method: 'POST' })).json()).toEqual({
				template: '/things/:id',
				id: '12',
			});
			expect(
				(
					await fetch(new URL('/things/12', base), {
						method: 'OPTIONS',
						headers: { origin: 'https://example.test', 'access-control-request-method': 'POST' },
					})
				).status,
			).toBe(204);
			expect(await (await fetch(new URL('/assets/test.txt', base))).text()).toBe('asset');
			expect(handlers).toBe(1);
		} finally {
			server.stop(true);
			await rm(publicDir, { recursive: true, force: true });
		}
	});

	test('native body overflow logs a dispatched chunked request as 413 and leaves pre-dispatch responses to Bun', async () => {
		const statuses: unknown[] = [];

		// Bun listens itself, so that its own ceiling can be small.
		const server = Bun.serve({
			hostname: '127.0.0.1',
			port: 0,
			development: false,
			maxRequestBodySize: 2048,
			routes: bunRoutes(
				{ '/upload': { POST: async (request: Request) => new Response(await request.text()) } },
				{ env: { MAX_REQUEST_BODY_BYTES: '1024' }, logger: completions(statuses) },
			),
			fetch: () => new Response(null, { status: 404 }),
		});

		try {
			const url = new URL('/upload', server.url);

			const body = 'x'.repeat(3072);

			const fixed = await fetch(url, { method: 'POST', body });

			expect(fixed.status).toBe(413);
			expect(await fixed.text()).toBe('');
			expect(statuses).toEqual([]);
			const chunked = await fetch(url, { method: 'POST', body: streamed(body) });

			expect(chunked.status).toBe(413);
			expect(await chunked.text()).toBe('');
			expect(statuses).toEqual([413]);
		} finally {
			server.stop(true);
		}
	});

	test('both declared and streamed overflows below the native ceiling get a JSON 413 and one completion each', async () => {
		const { server, statuses } = uploadServer();

		try {
			const payload = 'x'.repeat(2048);

			for (const body of [payload, streamed(payload)]) {
				const response = await fetch(new URL('/upload', server.url), {
					method: 'POST',
					headers: { Accept: 'application/json' },
					body,
				});

				expect(response.status).toBe(413);
				expect(response.headers.get('x-request-id')).toBeTruthy();
				expect(await response.json()).toMatchObject({ error: 'Payload Too Large' });
			}

			expect(statuses).toEqual([413, 413]);
		} finally {
			server.stop(true);
		}
	});

	test('a declared length over the default limit is refused by the framework and logged', async () => {
		const { server, statuses } = uploadServer();

		try {
			for (const body of ['x'.repeat(1025), 'x'.repeat(3_000_000)]) {
				const response = await fetch(new URL('/upload', server.url), {
					method: 'POST',
					headers: { Accept: 'application/json' },
					body,
				});

				expect(response.status).toBe(413);
				expect(await response.json()).toEqual({
					error: 'Payload Too Large',
					code: 'payload_too_large',
				});
			}

			expect(statuses).toEqual([413, 413]);
		} finally {
			server.stop(true);
		}
	});

	test('middleware enforces a stricter streaming limit and preserves native request params and identity', async () => {
		let validIdentity = false;

		const server = serve({
			port: 0,
			routes: {
				'/upload/:id': {
					POST: composeMiddleware(bodyLimit(8))(async (request: Request) => {
						validIdentity = server.requestIP(request) !== null;
						expect(Reflect.get(request, 'params').id).toBe('12');

						return new Response(await request.text());
					}),
				},
			},
		});

		try {
			expect(
				(
					await fetch(new URL('/upload/12', server.url), {
						method: 'POST',
						body: streamed('x'.repeat(64)),
					})
				).status,
			).toBe(413);
			const within = await fetch(new URL('/upload/12', server.url), {
				method: 'POST',
				body: streamed('eight!!!'),
			});

			expect(within.status).toBe(200);
			expect(await within.text()).toBe('eight!!!');
			expect(validIdentity).toBe(true);
		} finally {
			server.stop(true);
		}
	});

	test('multipart and cloned JSON bodies obey limits', async () => {
		const server = serve({
			port: 0,
			routes: {
				'/json': {
					POST: composeMiddleware(bodyLimit(16))(async (request: Request) => {
						const data = await request.clone().json();

						return Response.json({ data, original: await request.json() });
					}),
				},
				'/form': {
					POST: composeMiddleware(bodyLimit(512))(
						async (request: Request) =>
							new Response(String((await request.formData()).get('name'))),
					),
				},
			},
		});

		try {
			const response = await fetch(new URL('/json', server.url), {
				method: 'POST',
				body: streamed('{"ok":true}'),
			});

			expect(await response.json()).toEqual({ data: { ok: true }, original: { ok: true } });
			expect(
				(
					await fetch(new URL('/json', server.url), {
						method: 'POST',
						body: streamed(JSON.stringify({ name: 'x'.repeat(100) })),
					})
				).status,
			).toBe(413);
			const small = new FormData();

			small.set('name', 'valid');
			expect(
				await (await fetch(new URL('/form', server.url), { method: 'POST', body: small })).text(),
			).toBe('valid');
			const large = new FormData();

			large.set('name', 'x'.repeat(1000));
			// Stream the encoded multipart body so no Content-Length fast path is involved.
			const encoded = new Request('http://example.test', { method: 'POST', body: large });

			expect(
				(
					await fetch(new URL('/form', server.url), {
						method: 'POST',
						headers: encoded.headers,
						body: encoded.body,
					})
				).status,
			).toBe(413);
		} finally {
			server.stop(true);
		}
	});

	test('client cancellation reaches the native request signal while streaming', async () => {
		let admitted!: () => void;

		let aborted!: () => void;

		const ready = new Promise<void>((resolve) => {
			admitted = resolve;
		});

		const cancelled = new Promise<void>((resolve) => {
			aborted = resolve;
		});

		const server = serve({
			port: 0,
			routes: {
				'/*': composeMiddleware(bodyLimit(1024))(async (request: Request) => {
					request.signal.addEventListener('abort', aborted, { once: true });
					admitted();
					try {
						await request.text();
					} catch {
						return new Response('cancelled', { status: 499 });
					}

					return new Response('done');
				}),
			},
		});

		const controller = new AbortController();

		const body = new ReadableStream<Uint8Array>({
			start(stream) {
				stream.enqueue(new TextEncoder().encode('partial'));
			},
		});

		try {
			const pending = fetch(server.url, { method: 'POST', body, signal: controller.signal }).catch(
				(error) => error,
			);

			await ready;
			controller.abort();
			expect(await pending).toBeInstanceOf(Error);
			await Promise.race([
				cancelled,
				Bun.sleep(2000).then(() => {
					throw new Error('Missing native request cancellation');
				}),
			]);
		} finally {
			controller.abort();
			server.stop(true);
		}
	});

	test('a body limit that is not a positive number is refused before the server listens', () => {
		const policy = resolveHttpResponsePolicy({});

		expect(() => serve({ policy: { ...policy, maxBodyBytes: 0 } })).toThrow(RangeError);
	});
});
