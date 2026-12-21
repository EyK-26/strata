import { expect, spyOn, test } from 'bun:test';

import type { AppRouteDeclarations } from '@getstrata/bootstrap/contracts';
import { createTestApp, createTestClient } from '@getstrata/bootstrap/testing';
import { createInProcessHandler, createWebServer } from '@getstrata/bootstrap/web/server';
import { currentAuthUser } from '@getstrata/core/auth/authContext';
import { ApiTokenGuard, AuthManager, CompositeGuard } from '@getstrata/core/auth/guard';
import { createSessionCookie, readSession } from '@getstrata/core/auth/sessionCookie';
import { SessionGuard } from '@getstrata/core/auth/sessionGuard';
import { ValidationError } from '@getstrata/core/errors/http';
import { createAuthMiddleware } from '@getstrata/core/http/authMiddleware';
import { createCsrfMiddleware } from '@getstrata/core/http/csrfMiddleware';
import { composeMiddleware } from '@getstrata/core/http/middleware';
import { currentRequestMeta } from '@getstrata/core/http/requestMetaContext';
import { createJsonErrorMiddleware } from '@getstrata/core/http/response';
import { createApplication } from '@getstrata/core/runtime/application';

import { bounded, deferred, pending } from '../../fixtures/applicationOwnershipSupport';

const environment = { APP_ENV: 'test', APP_DEBUG: 'false' };

const origin = 'https://test.local';

const token = { secret: 'synthetic-csrf-secret', cookieName: 'test_csrf', production: true };

const session = {
	secret: 'synthetic-session-secret',
	cookieName: 'test_session',
	ttlSeconds: 3600,
	rememberTtlSeconds: 7200,
	production: true,
};

async function boot(routes: AppRouteDeclarations, closed: () => void = () => {}) {
	const application = createApplication({
		providers: [
			{
				name: 'owned-test-resource',
				async setup(scope) {
					await scope.acquire({
						name: 'owned-test-resource',
						open: () => ({ ok: true, value: true }),
						close: closed,
					});
				},
			},
		],
	});

	await application.start();

	return { application, routes };
}

function authRoutes(bearer = 'synthetic-bearer') {
	const auth = new AuthManager(
		new CompositeGuard([
			new ApiTokenGuard({
				token: bearer,
				user: { isActive: true, authVersion: 0, id: 99, role: 'member' },
			}),
			new SessionGuard(
				{
					async findByIdOrThrow(id) {
						return { id, role: 'member', auth_version: 1, is_active: true };
					},
				},
				{
					read: (request) => readSession(request, session),
					hasCredential: (request) =>
						request.headers.get('cookie')?.includes('test_session=') ?? false,
					abilities: () => [],
					validity: null,
				},
			),
		]),
	);

	const wrap = composeMiddleware(
		createJsonErrorMiddleware(),
		createAuthMiddleware(auth),
		createCsrfMiddleware({ token, targetOrigin: origin }),
	);

	return {
		'/csrf': wrap(() => {
			const issued = currentRequestMeta().resolveCsrfToken?.();

			if (!issued) {
				throw new Error('CSRF token demand was not installed.');
			}

			return Response.json({ token: issued });
		}),
		'/who': wrap(() => {
			const user = currentAuthUser();

			return Response.json({ id: user?.id ?? null }, { status: user ? 200 : 401 });
		}),
		'/login': {
			POST: wrap(async (request) => {
				const body: unknown = await request.json();

				const password: unknown =
					body && typeof body === 'object' ? Reflect.get(body, 'password') : undefined;

				if (password !== 'synthetic-password') {
					return new Response(null, { status: 401 });
				}

				return Response.json(
					{ ok: true },
					{
						headers: { 'set-cookie': createSessionCookie(1, { authVersion: 1 }, session) },
					},
				);
			}),
		},
		'/validate': {
			POST: wrap(async (request) => {
				const body: unknown = await request.json();

				const name: unknown =
					body && typeof body === 'object' ? Reflect.get(body, 'name') : undefined;

				if (typeof name !== 'string' || !name.trim()) {
					throw new ValidationError('Name is required.', { name: ['Required.'] });
				}

				return Response.json({ name });
			}),
		},
	};
}

test('explicit minimal boot owns no implicit database or listener and stop is idempotent', async () => {
	let closes = 0;

	const input = { ...environment };

	const app = await createTestApp({
		environment: input,
		origin,
		start: async (captured) => {
			expect(Object.isFrozen(captured)).toBe(true);
			expect(captured.APP_ENV).toBe('test');

			return boot({ '/ok': () => new Response('ok') }, () => {
				closes++;
			});
		},
	});

	input.APP_ENV = 'changed';
	expect(await (await app.get('/ok')).text()).toBe('ok');
	expect(app.app.application.state.phase).toBe('ready');
	const stopping = app.stop();

	expect(app.stop()).toBe(stopping);
	await stopping;
	expect(closes).toBe(1);
	await expect(app.get('/ok')).rejects.toThrow('not accepting');
	expect(() => app.client()).toThrow('stopping');
	await expect(createTestApp(undefined as never)).rejects.toThrow('explicit start');
});

test('real CSRF, login cookies and bearer guards stay isolated per app and per client', async () => {
	const app = await createTestApp({ environment, origin, start: () => boot(authRoutes()) });

	const otherApp = await createTestApp({
		environment,
		origin,
		start: () => boot(authRoutes('another-app-bearer')),
	});

	const browser = app.client();

	const guest = app.client();

	try {
		expect((await browser.postJson('/login', { password: 'synthetic-password' })).status).toBe(403);
		const issued = await browser.get('/csrf');

		expect(issued.status).toBe(200);
		expect(await issued.json()).toMatchObject({ token: expect.any(String) });
		expect(issued.headers.getSetCookie()).toHaveLength(1);
		expect(issued.headers.getSetCookie()[0]).toContain('__Host-test_csrf=');
		expect(issued.headers.getSetCookie()[0]).toContain('; Path=/; HttpOnly; SameSite=Lax;');
		expect(issued.headers.getSetCookie()[0]).toContain('; Secure');
		await browser.withCsrf('/csrf');
		expect((await browser.postJson('/login', { password: 'synthetic-password' })).status).toBe(200);
		expect(await (await browser.get('/who')).json()).toEqual({ id: 1 });
		expect((await guest.get('/who')).status).toBe(401);
		expect(app.actingAs({ bearer: 'synthetic-bearer' })).toBeDefined();
		expect(await (await app.get('/who')).json()).toEqual({ id: 99 });
		expect((await otherApp.actingAs({ bearer: 'synthetic-bearer' }).get('/who')).status).toBe(401);
		expect((await guest.get('/who', { headers: { 'x-authenticated-user-id': '99' } })).status).toBe(
			401,
		);
		expect((await app.actingAs({ bearer: 'unknown-credential' }).get('/who')).status).toBe(401);
		browser.asGuest();
		expect((await browser.get('/who')).status).toBe(401);
		expect((await browser.postJson('/login', { password: 'synthetic-password' })).status).toBe(403);
		app.asGuest();
		expect((await app.get('/who')).status).toBe(401);
	} finally {
		await Promise.all([app.stop(), otherApp.stop()]);
	}
});

test('application validation still returns its real error body and CSRF refresh stays explicit', async () => {
	const app = await createTestApp({ environment, origin, start: () => boot(authRoutes()) });

	try {
		await app.withCsrf('/csrf');
		const invalid = await app.postJson('/validate', { name: '' });

		expect(invalid.status).toBe(422);
		expect(await invalid.json()).toEqual({
			error: 'Name is required.',
			details: { name: ['Required.'] },
		});
		expect(await (await app.postJson('/validate', { name: 'Valid' })).json()).toEqual({
			name: 'Valid',
		});
	} finally {
		await app.stop();
	}
});

test('asGuest cannot be undone by an older concurrent cookie or CSRF response', async () => {
	const entered = deferred(),
		release = deferred();

	const app = await createTestApp({
		environment,
		origin,
		start: () =>
			boot({
				...authRoutes(),
				'/late-login': async () => {
					entered.resolve();
					await release.promise;

					return Response.json(
						{ token: 'old-token' },
						{
							headers: { 'set-cookie': createSessionCookie(1, { authVersion: 1 }, session) },
						},
					);
				},
			}),
	});

	try {
		const late = app.withCsrf('/late-login');

		await bounded(entered.promise);
		app.asGuest();
		release.resolve();
		await late;
		expect((await app.get('/who')).status).toBe(401);
		expect((await app.postJson('/login', { password: 'synthetic-password' })).status).toBe(403);
	} finally {
		release.resolve();
		await app.stop();
	}
});

test('cookie paths, expiry, secure flags and foreign domains obey one owned origin', async () => {
	const application = await boot({
		'/set': () => {
			const headers = new Headers();

			headers.append('set-cookie', 'root=first; Path=/');
			headers.append('set-cookie', 'secure=yes; Path=/; Secure');
			headers.append('set-cookie', 'private=yes; Path=/private');
			headers.append('set-cookie', 'expired=no; Path=/; Max-Age=0');

			return new Response('set', { headers });
		},
		'/delete': () =>
			new Response('deleted', {
				headers: { 'set-cookie': 'root=; Path=/; Max-Age=0' },
			}),
		'/foreign': () =>
			new Response('foreign', {
				headers: { 'set-cookie': 'foreign=no; Domain=other.test; Path=/' },
			}),
		'/*': (request: Request) => new Response(request.headers.get('cookie') ?? ''),
	});

	const secure = createTestClient(application, { environment, origin });

	const plain = createTestClient(application, { environment, origin: 'http://test.local' });

	try {
		await secure.get('/set');
		expect(await (await secure.get('/private/item')).text()).toBe(
			'private=yes; root=first; secure=yes',
		);
		expect(await (await secure.get('/private-neighbor')).text()).toBe('root=first; secure=yes');
		await secure.get('/delete');
		expect(await (await secure.get('/')).text()).toBe('secure=yes');
		await plain.get('/set');
		expect(await (await plain.get('/')).text()).toBe('root=first');
		await expect(secure.get('/foreign')).rejects.toThrow('another host');
		await secure.close();
		expect(application.application.state.phase).toBe('ready');
		expect((await plain.get('/')).status).toBe(200);
	} finally {
		await Promise.all([secure.close(), plain.close()]);
		await application.application.stop();
	}
});

test('closing cancels active request signals, drains actual work and then closes the app', async () => {
	const entered = deferred(),
		release = deferred();

	let closes = 0;

	let observed: AbortSignal | undefined;

	const app = await createTestApp({
		environment,
		origin,
		start: () =>
			boot(
				{
					'/slow': async (request: Request) => {
						observed = request.signal;
						entered.resolve();
						await release.promise;

						return new Response('settled');
					},
				},
				() => {
					closes++;
				},
			),
	});

	const running = app.get('/slow');

	try {
		await bounded(entered.promise);
		const stopping = app.stop();

		await pending(stopping);
		expect(observed?.aborted).toBe(true);
		expect(closes).toBe(0);
		release.resolve();
		await bounded(running);
		await bounded(stopping);
		expect(closes).toBe(1);
	} finally {
		release.resolve();
		await app.stop();
	}
});

test('client validation cannot send credentials to another authority', async () => {
	const app = await createTestApp({ environment, origin, start: () => boot(authRoutes()) });

	try {
		for (const path of [
			'//elsewhere.test/who',
			'https://elsewhere.test/who',
			'/\\elsewhere.test',
		]) {
			expect(() => app.get(path)).toThrow('absolute path');
		}

		expect(() => app.get('/\n/elsewhere.test/who')).toThrow('cannot cross');
		expect(() => app.get('/who', { headers: { host: 'elsewhere.test' } })).toThrow('Host');
		for (const bearer of [
			'',
			'invalid\ncredential',
			'invalid\u0000credential',
			'invalid\u001fcredential',
			'invalid\u007fcredential',
		]) {
			expect(() => app.actingAs({ bearer })).toThrow('actual bearer');
		}

		for (const invalid of [
			'file:///tmp/',
			'https://user:pass@test.local/',
			'https://test.local/path',
		]) {
			expect(() => createTestClient(app.app, { environment, origin: invalid })).toThrow(
				'HTTP origin',
			);
		}

		await expect(app.withCsrf('/who')).rejects.toThrow('refused');
	} finally {
		await app.stop();
	}
});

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

test('unsupported transports fail explicitly and a post-boot setup failure still closes its owner', async () => {
	let closed = 0;

	await expect(
		createTestApp({
			environment,
			origin,
			start: () =>
				boot({ '/assets/*': { dir: '/tmp' } }, () => {
					closed++;
				}),
		}),
	).rejects.toThrow('native asset');
	expect(closed).toBe(1);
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

test('shutdown preserves a real application cleanup failure', async () => {
	const app = await createTestApp({
		environment,
		origin,
		start: () =>
			boot({ '/ok': () => new Response('ok') }, () => {
				throw new Error('owned close');
			}),
	});

	await expect(app.stop()).rejects.toThrow(AggregateError);
	const errors = app.app.application.state.errors;

	expect(
		errors.some((entry) => entry.error instanceof Error && entry.error.message === 'owned close'),
	).toBe(true);
});

test('request cancellation cannot re-enter client creation during app stop', async () => {
	const entered = deferred(),
		release = deferred();

	let rejected = false;

	const app = await createTestApp({
		environment,
		origin,
		start: () =>
			boot({
				'/slow': async (request: Request) => {
					request.signal.addEventListener(
						'abort',
						() => {
							try {
								app.client();
							} catch {
								rejected = true;
							}
						},
						{ once: true },
					);
					entered.resolve();
					await release.promise;

					return new Response('finished');
				},
			}),
	});

	const running = app.get('/slow');

	try {
		await bounded(entered.promise);
		const closing = app.stop();

		await pending(closing);
		expect(rejected).toBe(true);
		release.resolve();
		await running;
		await closing;
	} finally {
		release.resolve();
		await app.stop();
	}
});

test('closing cancels an unread response body before releasing application resources', async () => {
	let cancelled = false;

	let closedAfterBody = false;

	const app = await createTestApp({
		environment,
		origin,
		start: () =>
			boot(
				{
					'/stream': () =>
						new Response(
							new ReadableStream({
								start(controller) {
									controller.enqueue(new TextEncoder().encode('partial'));
								},
								cancel() {
									cancelled = true;
								},
							}),
						),
				},
				() => {
					closedAfterBody = cancelled;
				},
			),
	});

	await app.get('/stream');
	await bounded(app.stop());
	expect(cancelled).toBe(true);
	expect(closedAfterBody).toBe(true);
});

test('a response deadline does not acknowledge the actual in-process producer', async () => {
	const entered = deferred(),
		release = deferred();

	let signal: AbortSignal | undefined;

	const handler = createInProcessHandler({
		environment,
		requestDeadlineMs: 20,
		routes: {
			'/slow': async (request: Request) => {
				signal = request.signal;
				entered.resolve();
				await release.promise;

				return new Response('late');
			},
		},
	});

	try {
		const response = handler(new Request(`${origin}/slow`));

		await bounded(entered.promise);
		expect((await bounded(response)).status).toBe(504);
		expect(signal?.aborted).toBe(true);
		const actual = handler.drain();

		await pending(actual);
		release.resolve();
		await bounded(actual);
	} finally {
		release.resolve();
		await handler.drain();
	}
});

test('form requests, explicit cancellation and response stream errors remain observable', async () => {
	const controller = new AbortController();

	const app = await createTestApp({
		environment,
		origin,
		start: () =>
			boot({
				'/form': {
					POST: async (request: Request) =>
						Response.json(Object.fromEntries(await request.formData())),
				},
				'/broken': () =>
					new Response(
						new ReadableStream({
							start(stream) {
								stream.error(new Error('body failed'));
							},
						}),
					),
				'/invalid-csrf': () => Response.json({ token: '' }),
				'/ok': () => new Response('ok'),
			}),
	});

	try {
		expect(await (await app.postForm('/form', { name: 'A & B' })).json()).toEqual({
			name: 'A & B',
		});
		controller.abort(new Error('caller cancelled'));
		await expect(app.get('/ok', { signal: controller.signal })).rejects.toThrow('caller cancelled');
		const broken = await app.get('/broken');

		await expect(broken.text()).rejects.toThrow('body failed');
		await expect(app.withCsrf('/invalid-csrf')).rejects.toThrow('non-empty JSON token');
		const unread = await app.get('/ok');

		await unread.body?.cancel('consumer finished');
	} finally {
		await app.stop();
	}
});

test('failed body cleanup is reported and does not skip application teardown', async () => {
	let closed = false;

	const failure = new Error('body disposal failed');

	const app = await createTestApp({
		environment,
		origin,
		start: () =>
			boot(
				{
					'/body': () =>
						new Response(
							new ReadableStream({
								cancel() {
									throw failure;
								},
							}),
						),
				},
				() => {
					closed = true;
				},
			),
	});

	await app.get('/body');
	await expect(app.stop()).rejects.toThrow(AggregateError);
	expect(closed).toBe(true);
});

test('setup preserves both unsupported-route and actual owner cleanup failures', async () => {
	await expect(
		createTestApp({
			environment,
			origin,
			start: () =>
				boot({ '/asset': { dir: '/tmp' } }, () => {
					throw new Error('close failed');
				}),
		}),
	).rejects.toThrow('setup and cleanup failed');
});

test('refusing a foreign cookie still disposes its real response body', async () => {
	let cancelled = false;

	const app = await createTestApp({
		environment,
		origin,
		start: () =>
			boot({
				'/foreign': () =>
					new Response(
						new ReadableStream({
							cancel() {
								cancelled = true;
							},
						}),
						{ headers: { 'set-cookie': 'foreign=no; Domain=other.test' } },
					),
			}),
	});

	try {
		await expect(app.get('/foreign')).rejects.toThrow('another host');
		expect(cancelled).toBe(true);
	} finally {
		await app.stop();
	}
});

test('a borrowed client refuses work if its original application stops before dispatch', async () => {
	let calls = 0;

	const app = await boot({
		'/ok': () => {
			calls++;

			return new Response('ok');
		},
	});

	const client = createTestClient(app, { environment, origin });

	const running = client.get('/ok');

	const stopping = app.application.stop();

	try {
		await expect(running).rejects.toThrow('not accepting');
		await stopping;
		expect(calls).toBe(0);
	} finally {
		await client.close();
		await app.application.stop();
	}
});

test('a bodyless response can set a scoped cookie that expires between requests', async () => {
	const app = await createTestApp({
		environment,
		origin,
		start: () =>
			boot({
				'/team/set': () => {
					const headers = new Headers();

					headers.append('set-cookie', 'malformed');
					headers.append('set-cookie', 'team=active; Expires=Tue, 01 Jan 2030 00:00:00 GMT');

					return new Response(null, { status: 204, headers });
				},
				'/*': (request: Request) => new Response(request.headers.get('cookie') ?? ''),
			}),
	});

	const deadline = Date.parse('2030-01-01T00:00:00Z');

	const clock = spyOn(Date, 'now').mockReturnValue(deadline - 1000);

	try {
		const response = await app.get('/team/set');

		expect(response.status).toBe(204);
		expect(response.body).toBeNull();
		expect(await (await app.get('/team/today')).text()).toBe('team=active');
		expect(await (await app.get('/teams')).text()).toBe('');
		clock.mockReturnValue(deadline);
		expect(await (await app.get('/team/today')).text()).toBe('');
	} finally {
		clock.mockRestore();
		await app.stop();
	}
});

test('invalid cookies preserve both the validation error and a failed body cancellation', async () => {
	const failure = new Error('dispose failed');

	const app = await createTestApp({
		environment,
		origin,
		start: () =>
			boot({
				'/foreign': () =>
					new Response(
						new ReadableStream({
							cancel() {
								throw failure;
							},
						}),
						{ headers: { 'set-cookie': 'foreign=no; Domain=other.test' } },
					),
			}),
	});

	try {
		const error = await app.get('/foreign').catch((cause: unknown) => cause);

		if (!(error instanceof AggregateError)) {
			throw new Error('Expected both cookie and disposal errors.');
		}

		expect(error.errors).toEqual([expect.any(TypeError), failure]);
	} finally {
		await app.stop();
	}
});

test('resource writes preserve client identity and control verb and JSON encoding', async () => {
	const echo = async (request: Request) =>
		Response.json({
			method: request.method,
			type: request.headers.get('content-type'),
			auth: request.headers.get('authorization'),
			body: await request.text(),
		});

	const app = await createTestApp({
		environment,
		origin,
		start: () =>
			boot({
				'/products/1': { PUT: echo, PATCH: echo, DELETE: echo },
			}),
	});

	try {
		const buyer = app.client().actingAs({ bearer: 'buyer' });

		for (const [method, write] of [
			['PUT', buyer.putJson],
			['PATCH', buyer.patchJson],
			['DELETE', buyer.deleteJson],
		] as const) {
			const response = await write(
				'/products/1',
				{ name: 'bag' },
				{ method: 'GET', headers: { 'content-type': 'text/plain' } },
			);

			expect(await response.json()).toEqual({
				method,
				type: 'application/json',
				auth: 'Bearer buyer',
				body: '{"name":"bag"}',
			});
		}

		expect(await (await app.deleteJson('/products/1')).json()).toEqual({
			method: 'DELETE',
			type: null,
			auth: null,
			body: '',
		});
	} finally {
		await app.stop();
	}
});
