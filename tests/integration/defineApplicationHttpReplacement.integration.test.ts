import { expect, test } from 'bun:test';
import { ok } from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { defineRoutes, get, post } from '@getstrata/bootstrap/routes';
import { absentAuth } from '@getstrata/core/auth/guard';
import type { Application } from '@getstrata/core/contracts/application';
import { createServiceToken } from '@getstrata/core/contracts/token';
import { currentRequestMeta } from '@getstrata/core/http/requestMetaContext';

import {
	type ApplicationAuthServices,
	type BootstrappedApp,
	buildApplicationRoutes,
	composeDefinition,
} from '../../src/bootstrap/application/compose';
import { composeRouteMaps } from '../../src/bootstrap/routeCompiler';
import { withIsolatedPostgres } from '../helpers/isolatedPostgres';

const assetContents = 'Native static fixture: Žluťoučký kůň.\n';

async function fixture(
	work: (
		app: BootstrappedApp,
		counters: { raw: number; module: number; authentication: number },
	) => Promise<void>,
): Promise<void> {
	await withIsolatedPostgres(async (database) => {
		const root = await mkdtemp(join(tmpdir(), 'strata-http-replacement-'));

		const counters = { raw: 0, module: 0, authentication: 0 };

		let owner: Application | undefined;

		const form = () => {
			const token = currentRequestMeta().resolveCsrfToken?.();

			ok(token, 'The composed application must install the real CSRF token demand.');

			return Response.json({ token });
		};

		const raw = {
			'/plain-form': {
				GET: form,
				POST: () => {
					counters.raw++;

					return Response.json({ accepted: 'raw' });
				},
			},
		};

		const definition = composeDefinition({
			root,
			frontend: 'react',
			tenancy: 'none',
			database: () => ({ url: database.url, max: 2 }),
			auth: {
				token: createServiceToken<ApplicationAuthServices>('replacement.auth'),
				create: (): ApplicationAuthServices => ({
					metadata: () => ({
						authenticate: async () => {
							counters.authentication++;

							return absentAuth;
						},
						memberships: async () => [],
						userTenantId: async () => 1,
						tenant: async () => null,
					}),
					config: {
						signatureSecret: 'replacement-signed-url-secret-of-sufficient-length',
						sessionCookie: { cookieName: 'replacement_session', production: false },
						passwordConfirmation: {
							secret: 'replacement-confirmation-secret-of-sufficient-length',
							cookieName: 'replacement_confirmed',
							ttlSeconds: 60,
						},
					},
				}),
			},
			migrate: async () => {
				throw new Error('HTTP acceptance must not run implicit migrations.');
			},
			register: {
				renderPage: (page) => `<!doctype html><html><body>${page}</body></html>`,
				jobs: [],
				listeners: [],
				modules: [
					{
						name: 'plain-web-fixture',
						webRoutes: defineRoutes({
							form: get('/module-form', () => form()),
							submit: post('/module-form', () => {
								counters.module++;

								return Response.json({ accepted: 'module' });
							}),
						}),
					},
				],
			},
			routes: (dependencies, modules, options) =>
				composeRouteMaps(raw, buildApplicationRoutes(dependencies, modules, options)),
		});

		try {
			await mkdir(join(root, 'public/assets'), { recursive: true });
			await writeFile(join(root, 'public/assets/fixture.txt'), assetContents);

			const app = await definition.boot({
				mode: 'http',
				migrate: false,
				environment: {
					APP_ENV: 'test',
					APP_DEBUG: 'false',
					APP_URL: 'http://test.local',
					APP_KEY_PREFIX: 'replacement',
					DATABASE_URL: database.url,
					TENANCY_DRIVER: 'none',
					FRONTEND_MODE: 'react',
					CACHE_DRIVER: 'array',
					QUEUE_DRIVER: 'sync',
					MAIL_DRIVER: 'log',
					REDIS_URL: '',
					SESSION_SECRET: 'replacement-session-secret-of-sufficient-length',
					SIGNED_URL_SECRET: 'replacement-signed-url-secret-of-sufficient-length',
					TOKEN_HASH_PEPPER: 'replacement-token-pepper-of-sufficient-length',
					AUTH_DEV_HEADERS: 'false',
					OTEL_SDK_DISABLED: 'true',
				},
				server: { port: 0, native: { hostname: '127.0.0.1' } },
				onConstructed(application) {
					owner = application;
				},
			});

			await work(app, counters);
		} finally {
			try {
				if (owner) {
					expect((await owner.stop({ reason: 'HTTP_REPLACEMENT_TEST_DONE' })).successful).toBe(
						true,
					);
				}
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		}
	}, 'http_replacement');
}

function assertResponsePolicy(response: Response, requestId: string): void {
	expect(response.headers.get('x-request-id')).toBe(requestId);
	expect(response.headers.get('x-content-type-options')).toBe('nosniff');
	expect(response.headers.get('x-frame-options')).toBe('DENY');
	expect(response.headers.get('referrer-policy')).toBe('strict-origin-when-cross-origin');
	expect(response.headers.get('cross-origin-opener-policy')).toBe('same-origin');
	expect(response.headers.get('content-security-policy')).toBeTruthy();
	expect(response.headers.getSetCookie()).toEqual([]);
}

test('composeDefinition protects plain application and unwrapped web-module POSTs before handler effects', () =>
	fixture(async (app, counters) => {
		ok(app.server);

		const origin = app.server.url.origin;

		for (const [path, counter] of [
			['/plain-form', 'raw'],
			['/module-form', 'module'],
		] as const) {
			const form = await fetch(new URL(path, origin));

			const body: unknown = await form.json();

			expect(form.status).toBe(200);
			ok(body && typeof body === 'object');

			const token: unknown = Reflect.get(body, 'token');

			ok(typeof token === 'string' && token.length > 0);

			const cookies = form.headers.getSetCookie();

			expect(cookies).toHaveLength(1);

			const cookie = cookies[0]?.split(';')[0];

			ok(cookie);
			expect(cookie).toStartWith('replacement_csrf=');
			expect(decodeURIComponent(cookie.slice(cookie.indexOf('=') + 1))).toBe(token);

			const rejectedHeaders: readonly Record<string, string>[] = [
				{ origin },
				{ cookie, 'x-csrf-token': token },
				{ cookie, 'x-csrf-token': token, origin: 'https://other.invalid' },
				{ cookie, 'x-csrf-token': 'invalid-proof', origin },
				{ origin, authorization: 'Bearer unverified' },
			];

			for (const headers of rejectedHeaders) {
				const rejected = await fetch(new URL(path, origin), { method: 'POST', headers });

				expect(rejected.status).toBe(403);
				await rejected.text();
				expect(counters[counter]).toBe(0);
			}

			const accepted = await fetch(new URL(path, origin), {
				method: 'POST',
				headers: { cookie, 'x-csrf-token': token, origin },
			});

			expect(accepted.status).toBe(200);
			expect(await accepted.json()).toEqual({ accepted: counter });
			expect(counters[counter]).toBe(1);
		}
	}));

test('composeDefinition native assets retain security policy and request identity on GET, HEAD and 304', () =>
	fixture(async (app, counters) => {
		ok(app.server);

		const url = new URL('/assets/fixture.txt', app.server.url);

		const first = await fetch(url, { headers: { 'x-request-id': 'static-get' } });

		expect(first.status).toBe(200);
		assertResponsePolicy(first, 'static-get');
		expect(first.headers.get('content-type')).toContain('text/plain');
		expect(await first.text()).toBe(assetContents);

		const etag = first.headers.get('etag');

		const modified = first.headers.get('last-modified');

		ok(etag, 'Native assets must expose the validator consumed by conditional GET.');
		ok(modified, 'Native assets must retain their modification validator.');
		expect(Number.isFinite(Date.parse(modified))).toBe(true);

		const head = await fetch(url, { method: 'HEAD', headers: { 'x-request-id': 'static-head' } });

		expect(head.status).toBe(200);
		assertResponsePolicy(head, 'static-head');
		expect(head.headers.get('content-length')).toBe(String(Buffer.byteLength(assetContents)));
		expect(head.headers.get('etag')).toBe(etag);
		expect(head.headers.get('last-modified')).toBe(modified);
		expect(await head.text()).toBe('');

		const validators: readonly Record<string, string>[] = [
			{ 'if-none-match': etag },
			{ 'if-modified-since': modified },
		];

		for (const method of ['GET', 'HEAD']) {
			for (const validator of validators) {
				const requestId = `static-conditional-${method.toLowerCase()}`;

				const cached = await fetch(url, {
					method,
					headers: { ...validator, 'x-request-id': requestId },
				});

				expect(cached.status).toBe(304);
				assertResponsePolicy(cached, requestId);
				expect(await cached.text()).toBe('');
			}
		}

		const changed = await fetch(url, {
			headers: {
				'if-none-match': '"different-representation"',
				'if-modified-since': modified,
				'x-request-id': 'static-validator-precedence',
			},
		});

		expect(changed.status).toBe(200);
		assertResponsePolicy(changed, 'static-validator-precedence');
		expect(await changed.text()).toBe(assetContents);
		expect(counters.authentication).toBe(0);
		expect(counters.raw).toBe(0);
		expect(counters.module).toBe(0);
	}));
