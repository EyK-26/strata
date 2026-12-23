import { afterEach, beforeEach, describe, expect, test } from 'bun:test';

import {
	CORE_AUTH_TOKEN,
	CORE_CONFIG_TOKEN,
	CORE_HTTP_CLEANUP_TOKEN,
	CORE_THROTTLE_QUOTA_POLICY_TOKEN,
	REDIS_URL_CONFIG_KEY,
} from '@getstrata/bootstrap/config';
import type { AppDependencies } from '@getstrata/bootstrap/contracts';
import { ConfigStore, ServiceContainer } from '@getstrata/bootstrap/contracts';
import { createHttpKernel, readHttpRoutePolicy } from '@getstrata/bootstrap/httpKernel';
import { HTTP_PERSISTENCE_OPTIONS } from '@getstrata/bootstrap/httpPersistence';
import { establishedAuthReader } from '@getstrata/core/auth/authReader';
import { AuthManager, GuestGuard } from '@getstrata/core/auth/guard';
import {
	createPasswordConfirmCookie,
	passwordConfirmOptionsFromEnvironment,
} from '@getstrata/core/auth/passwordConfirmCookie';
import { CacheRepository } from '@getstrata/core/cache/repository';
import { SimpleCache } from '@getstrata/core/cache/simpleCache';
import { SimpleCacheStore } from '@getstrata/core/cache/simpleCacheStore';
import {
	CORE_ABILITY_CHECKER_TOKEN,
	CORE_TRACING_RUNTIME_TOKEN,
} from '@getstrata/core/contracts/serviceTokens';
import { ForbiddenError } from '@getstrata/core/errors/http';
import {
	csrfTokenOptionsFromEnvironment,
	resolveCsrfTokenForRequest,
} from '@getstrata/core/http/csrfToken';
import { runWithRequestMeta } from '@getstrata/core/http/requestMetaContext';
import { temporarySignedUrl } from '@getstrata/core/http/signedUrl';
import { requireConfiguredSecret } from '@getstrata/core/runtime/appKeyPrefix';
import { createTracingRuntime } from '@getstrata/core/tracing/tracingMiddleware';
import { InMemorySpanExporter } from '@opentelemetry/sdk-trace';

import {
	enableDevAuthHeaders,
	guestGuardOptions,
	restoreDevAuthHeaders,
} from '../helpers/devAuthHeaders';
import { useRepositoryAppFeatures } from '../helpers/repositoryAppFeatures';
import { restoreEnvVar } from '../helpers/restoreEnv';
import { createMockDependencies } from '../unit/testHelpers';

useRepositoryAppFeatures();

function createKernelDependencies(config?: ConfigStore): AppDependencies {
	const container = new ServiceContainer();

	container.set(CORE_AUTH_TOKEN, new AuthManager(new GuestGuard(guestGuardOptions())));

	if (config) {
		container.set(CORE_CONFIG_TOKEN, config);
	}

	return createMockDependencies(
		container,
		new CacheRepository(new SimpleCacheStore(new SimpleCache(60_000, 20))),
	);
}

describe('HttpKernel', () => {
	test('rejects unknown policy values from untyped route declarations at registration', () => {
		const kernel = createHttpKernel(createKernelDependencies());

		const handler = async () => new Response('ok');

		for (const [option, field] of [
			['auth', 'authentication'],
			['csrf', 'CSRF'],
		] as const) {
			expect(() => kernel.route(handler, { [option]: 'unknown' })).toThrow(
				`Invalid route ${field}`,
			);
		}

		// Throttle names are open to application registrations; an unregistered name still fails.
		expect(() => kernel.route(handler, { throttle: 'unknown' })).toThrow(
			'Unknown route throttle "unknown".',
		);
	});
	let previousHeaders: string | undefined;

	beforeEach(() => {
		previousHeaders = enableDevAuthHeaders();
	});
	afterEach(() => {
		restoreDevAuthHeaders(previousHeaders);
	});
	test('response tracing uses only the runtime installed in this application container', async () => {
		const exporterA = new InMemorySpanExporter();

		const exporterB = new InMemorySpanExporter();

		const runtimeA = createTracingRuntime({
			exporter: exporterA,
			serviceName: 'kernel-a',
			env: { OTEL_SDK_DISABLED: 'false' },
		});

		const runtimeB = createTracingRuntime({
			exporter: exporterB,
			serviceName: 'kernel-b',
			env: { OTEL_SDK_DISABLED: 'false' },
		});

		try {
			const dependenciesA = createKernelDependencies();

			const dependenciesB = createKernelDependencies();

			dependenciesA.container.set(CORE_TRACING_RUNTIME_TOKEN, runtimeA);
			dependenciesB.container.set(CORE_TRACING_RUNTIME_TOKEN, runtimeB);
			const handlerA = createHttpKernel(dependenciesA).document(async () => new Response('a'));

			const handlerB = createHttpKernel(dependenciesB).document(async () => new Response('b'));

			const [responseA, responseB] = await Promise.all([
				handlerA(new Request('http://a')),
				handlerB(new Request('http://b')),
			]);

			expect(responseA.headers.get('x-trace-id')).toHaveLength(32);
			expect(responseB.headers.get('x-trace-id')).toHaveLength(32);
			await runtimeA.forceFlush();
			expect(exporterA.getFinishedSpans()).toHaveLength(1);
			expect(exporterB.getFinishedSpans()).toHaveLength(0);
			await runtimeA.shutdown();
			await handlerB(new Request('http://b/next'));
			await runtimeB.forceFlush();
			expect(exporterB.getFinishedSpans()).toHaveLength(2);
			const untraced = createHttpKernel(createKernelDependencies()).document(
				async () => new Response(),
			);

			const untracedResponse = await untraced(
				new Request('http://untraced', { headers: { 'x-request-id': 'local-correlation' } }),
			);

			expect(untracedResponse.headers.get('x-trace-id')).toBeNull();
			expect(untracedResponse.headers.get('x-request-id')).toBe('local-correlation');
		} finally {
			await Promise.allSettled([runtimeA.shutdown(), runtimeB.shutdown()]);
		}
	});

	test('API quota DI works in local mode without weakening login/register protection', async () => {
		const config = new ConfigStore();

		config.set(REDIS_URL_CONFIG_KEY, '');
		const dependencies = createKernelDependencies(config);

		dependencies.container.set(CORE_THROTTLE_QUOTA_POLICY_TOKEN, () => 0);
		const kernel = createHttpKernel(dependencies);

		const response = await kernel.route(async () => new Response('bypass'))(
			new Request('http://example.test/a', { headers: { accept: 'application/json' } }),
		);

		expect(response.status).toBe(429);
		expect(
			(
				await kernel.route(async () => new Response('ok'), { throttle: 'login' })(
					new Request('http://example.test/login'),
				)
			).status,
		).toBe(200);
		expect(
			(
				await kernel.route(async () => new Response('ok'), { throttle: 'register' })(
					new Request('http://example.test/register'),
				)
			).status,
		).toBe(200);
	});

	test('SCIM routes share a per-app quota and stop accepting work on disposal', async () => {
		const config = new ConfigStore();

		config.set(REDIS_URL_CONFIG_KEY, '');
		const kernel = createHttpKernel(createKernelDependencies(config));

		const options = { maxAttempts: 1, decaySeconds: 60 };

		const users = kernel.scimThrottle(options);

		const groups = kernel.scimThrottle(options);

		const request = new Request('http://example.test/scim', {
			headers: { authorization: 'Bearer scim-credential' },
		});

		const next = async () => new Response('ok');

		try {
			expect((await users(request, next)).status).toBe(200);
			expect((await groups(request, next)).status).toBe(429);
		} finally {
			kernel.dispose();
		}
		expect((await users(request, next)).status).toBe(503);
	});

	test('kernel cleanup completes even if a custom throttle cleanup fails', () => {
		const kernel = createHttpKernel(createKernelDependencies());

		let cleaned = 0;

		const middleware = async (_request: Request, next: () => Promise<Response>) => await next();

		kernel.ownThrottle(
			Object.assign(middleware.bind(null), {
				dispose: () => {
					cleaned++;
				},
			}),
		);
		kernel.ownThrottle(
			Object.assign(middleware.bind(null), {
				dispose: () => {
					throw new Error('custom');
				},
			}),
		);
		expect(() => kernel.dispose()).toThrow('HTTP throttle cleanup failed');
		expect(cleaned).toBe(1);
		kernel.dispose();
		const late = Object.assign(middleware.bind(null), {
			dispose: () => {
				cleaned++;
			},
		});

		expect(() => kernel.ownThrottle(late)).toThrow('disposed');
		expect(cleaned).toBe(2);
	});

	test.skipIf(!process.env.REDIS_URL)(
		'kernel also disposes distributed API admission',
		async () => {
			const config = new ConfigStore();

			config.set(REDIS_URL_CONFIG_KEY, process.env.REDIS_URL);
			const kernel = createHttpKernel(createKernelDependencies(config));

			const handler = kernel.route(async () => new Response('ok'));

			const request = new Request('http://example.test/a', {
				headers: { accept: 'application/json' },
			});

			try {
				expect((await handler(request)).status).toBe(200);
				kernel.dispose();
				expect((await handler(request)).status).toBe(503);
			} finally {
				kernel.dispose();
			}
		},
	);

	test('registered kernel cleanup disposes local route throttles and closes admission', async () => {
		const config = new ConfigStore();

		config.set(REDIS_URL_CONFIG_KEY, '');
		const dependencies = createKernelDependencies(config);

		const cleanups: Array<() => void> = [];

		dependencies.container.set(CORE_HTTP_CLEANUP_TOKEN, (cleanup) => {
			cleanups.push(cleanup);
		});
		const kernel = createHttpKernel(dependencies);

		const handler = kernel.route(async () => new Response('ok'));

		const request = new Request('http://example.test/a', {
			headers: { accept: 'application/json' },
		});

		expect((await handler(request)).status).toBe(200);
		expect(cleanups).toHaveLength(1);
		for (const cleanup of cleanups) {
			cleanup();
		}

		kernel.dispose();
		expect((await handler(request)).status).toBe(503);
		expect(() => kernel.route(async () => new Response('bypass'), { throttle: 'login' })).toThrow(
			'disposed',
		);
	});

	test('global response policy observes one explicit authentication before business work', async () => {
		const dependencies = createKernelDependencies();

		let calls = 0;

		dependencies.container.set(CORE_AUTH_TOKEN, {
			...establishedAuthReader,
			authenticate: async () => {
				calls++;

				return {
					status: 'authenticated',
					user: { isActive: true, authVersion: 0, id: 1, role: 'admin' },
					credentialSource: 'session',
				};
			},
			resolveWithSource: async () => {
				calls++;

				return {
					user: { isActive: true, authVersion: 0, id: 1, role: 'admin' },
					credentialSource: 'session',
				};
			},
		});
		const kernel = createHttpKernel(dependencies);

		const response = await kernel.route(async () => new Response('ok'), {
			surface: 'web',
			auth: 'verified',
			admin: true,
		})(
			new Request('http://example.test/admin', {
				headers: { 'x-request-id': 'kernel-owned-request' },
			}),
		);

		expect(response.status).toBe(200);
		expect(response.headers.get('x-request-id')).toBe('kernel-owned-request');
		expect(calls).toBe(1);
	});

	test('replaces a client request id that is not a short visible-ASCII token', async () => {
		const kernel = createHttpKernel(createKernelDependencies());

		const route = kernel.route(async () => new Response('ok'), { surface: 'web' });

		const accepted = ['abc-123', 'trace.42:7_x', 'dGVzdA+/=', 'kong#1@edge', 'a'.repeat(200)];

		const replaced = ['', ' ', 'a'.repeat(201), 'two words', 'line\tbreak', 'say"hi', 'a\\b', 'é'];

		for (const value of [...accepted, ...replaced]) {
			const response = await route(
				new Request('http://example.test/public', { headers: { 'x-request-id': value } }),
			);

			const echoed = response.headers.get('x-request-id');

			expect(response.status).toBe(200);

			if (accepted.includes(value)) {
				expect(echoed).toBe(value);
			} else {
				expect(echoed).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
			}
		}
	});

	test('the api group holds only CSRF; the route, not the group, carries the API throttle', () => {
		const config = new ConfigStore();

		config.set(REDIS_URL_CONFIG_KEY, '');

		for (const kernel of [
			createHttpKernel(createKernelDependencies()),
			createHttpKernel(createKernelDependencies(config)),
		]) {
			try {
				// A throttle inside the group would count once per nested wrap of the same request.
				expect(
					readHttpRoutePolicy(kernel.route(() => new Response('ok')))?.filter(
						(name) => name === 'csrf',
					),
				).toHaveLength(1);
			} finally {
				kernel.dispose();
			}
		}
	});

	test('login route keys JSON login on parsed email, not a missing body', async () => {
		const previousMax = process.env.LOGIN_RATE_LIMIT_PER_WINDOW;

		const previousWindow = process.env.LOGIN_RATE_LIMIT_WINDOW_SECONDS;

		process.env.LOGIN_RATE_LIMIT_PER_WINDOW = '1';
		process.env.LOGIN_RATE_LIMIT_WINDOW_SECONDS = '60';

		try {
			const kernel = createHttpKernel(createKernelDependencies());

			// Isolate email-keyed credential admission; CSRF is tested on web login routes below.
			const handler = kernel.route(
				async (request) => {
					const body = (await request.json()) as { email?: string };

					return Response.json({ ok: true, email: body.email ?? null });
				},
				{ throttle: 'login', csrf: 'exempt' },
			);

			await runWithRequestMeta({ ipAddress: '203.0.113.41', userAgent: null }, async () => {
				const missing = await handler(
					new Request('http://example.test/api/v1/auth/login', {
						method: 'POST',
						headers: { 'content-type': 'application/json' },
						body: JSON.stringify({}),
					}),
				);

				expect(missing.status).toBe(200);
				expect(await missing.json()).toEqual({ ok: true, email: null });

				const demo = await handler(
					new Request('http://example.test/api/v1/auth/login', {
						method: 'POST',
						headers: { 'content-type': 'application/json' },
						body: JSON.stringify({ email: 'demo@example.com' }),
					}),
				);

				expect(demo.status).toBe(200);

				const demoAgain = await handler(
					new Request('http://example.test/api/v1/auth/login', {
						method: 'POST',
						headers: { 'content-type': 'application/json' },
						body: JSON.stringify({ email: 'demo@example.com' }),
					}),
				);

				expect(demoAgain.status).toBe(429);

				const other = await handler(
					new Request('http://example.test/api/v1/auth/login', {
						method: 'POST',
						headers: { 'content-type': 'application/json' },
						body: JSON.stringify({ email: 'other@example.com' }),
					}),
				);

				expect(other.status).toBe(200);
			});
		} finally {
			restoreEnvVar('LOGIN_RATE_LIMIT_PER_WINDOW', previousMax);
			restoreEnvVar('LOGIN_RATE_LIMIT_WINDOW_SECONDS', previousWindow);
		}
	});

	test('web routes defer CSRF cookies until a token is used and still guard unsafe requests', async () => {
		const previous = process.env.FRONTEND_MODE;

		process.env.FRONTEND_MODE = 'react';

		try {
			const kernel = createHttpKernel(createKernelDependencies());

			const handler = kernel.route(async () => new Response('ok'), { surface: 'web' });

			const getResponse = await handler(new Request('http://example.test/organizations'));

			expect(getResponse.status).toBe(200);
			expect(getResponse.headers.get('set-cookie')).toBeNull();

			const form = kernel.route(
				async (request) =>
					new Response(
						resolveCsrfTokenForRequest(request, csrfTokenOptionsFromEnvironment(process.env)),
					),
				{ surface: 'web' },
			);

			const page = await runWithRequestMeta({ ipAddress: null, userAgent: null }, async () =>
				form(new Request('http://example.test/organizations/new')),
			);

			expect(page.headers.get('set-cookie')).toContain('strata_csrf=');
			expect(await page.text()).not.toBe('');

			const postResponse = await handler(
				new Request('http://example.test/organizations', { method: 'POST' }),
			);

			expect(postResponse.status).toBe(403);
			expect(await postResponse.text()).toContain('Invalid or missing CSRF token.');
		} finally {
			restoreEnvVar('FRONTEND_MODE', previous);
		}
	});

	test('wrap api maps CSRF failures to JSON 403', async () => {
		const previous = process.env.FRONTEND_MODE;

		process.env.FRONTEND_MODE = 'api';

		try {
			const kernel = createHttpKernel(createKernelDependencies());

			const handler = kernel.route(async () => Response.json({ ok: true }));

			const response = await handler(
				new Request('http://example.test/api/v1/auth/login', { method: 'POST' }),
			);

			expect(response.status).toBe(403);
			expect(response.headers.get('content-type')).toContain('json');
			expect(await response.json()).toEqual({
				error: 'Invalid or missing CSRF token.',
				code: 'csrf_token_mismatch',
			});

			const get = kernel.route(async (request) =>
				Response.json({
					token: resolveCsrfTokenForRequest(request, csrfTokenOptionsFromEnvironment(process.env)),
				}),
			);

			const issued = await runWithRequestMeta({ ipAddress: null, userAgent: null }, async () =>
				get(new Request('http://example.test/api/v1/auth/csrf')),
			);

			const issuedBody = (await issued.json()) as { token: string };

			const cookie = issued.headers.getSetCookie()[0]?.split(';')[0] ?? '';

			expect(decodeURIComponent(cookie.slice(cookie.indexOf('=') + 1))).toBe(issuedBody.token);
			const allowed = await handler(
				new Request('http://example.test/api/v1/auth/login', {
					method: 'POST',
					headers: { cookie, 'x-csrf-token': issuedBody.token, origin: 'http://example.test' },
				}),
			);

			expect(allowed.status).toBe(200);
			expect(await allowed.json()).toEqual({ ok: true });
		} finally {
			restoreEnvVar('FRONTEND_MODE', previous);
		}
	});

	test('wrapApi maps thrown HTTP errors to JSON status codes', async () => {
		const previous = process.env.FRONTEND_MODE;

		process.env.FRONTEND_MODE = 'api';

		try {
			const kernel = createHttpKernel(createKernelDependencies());

			const handler = kernel.route(
				async () => {
					throw new ForbiddenError('reports:export required');
				},
				{ auth: 'required' },
			);

			const response = await handler(
				new Request('http://example.test/api/reports', {
					headers: {
						accept: 'application/json',
						'x-authenticated-user-id': '1',
						'x-authenticated-user-role': 'admin',
					},
				}),
			);

			expect(response.status).toBe(403);
			expect(await response.json()).toEqual({ error: 'reports:export required' });
		} finally {
			restoreEnvVar('FRONTEND_MODE', previous);
		}
	});

	test('wrapApi stays JSON in react even without an Accept header', async () => {
		const previous = process.env.FRONTEND_MODE;

		process.env.FRONTEND_MODE = 'react';

		try {
			const kernel = createHttpKernel(createKernelDependencies());

			const handler = kernel.route(
				async () => {
					throw new ForbiddenError('reports:export required');
				},
				{ auth: 'required' },
			);

			const response = await handler(
				new Request('http://example.test/api/reports', {
					headers: {
						'x-authenticated-user-id': '1',
						'x-authenticated-user-role': 'admin',
					},
				}),
			);

			expect(response.status).toBe(403);
			expect(response.headers.get('content-type')).toContain('json');
			expect(await response.json()).toEqual({ error: 'reports:export required' });
		} finally {
			restoreEnvVar('FRONTEND_MODE', previous);
		}
	});

	test('web login route applies the web group so CSRF failures become HTML 403', async () => {
		const previous = process.env.FRONTEND_MODE;

		process.env.FRONTEND_MODE = 'react';

		try {
			const kernel = createHttpKernel(createKernelDependencies());

			const handler = kernel.route(async () => new Response('ok'), {
				surface: 'web',
				throttle: 'login',
				onThrottled: async () => new Response('slow', { status: 429 }),
			});

			const postResponse = await handler(
				new Request('http://example.test/login', { method: 'POST' }),
			);

			expect(postResponse.status).toBe(403);
			expect(await postResponse.text()).toContain('Invalid or missing CSRF token.');
		} finally {
			restoreEnvVar('FRONTEND_MODE', previous);
		}
	});

	test('web login route replaces JSON 429 with the HTML throttle handler', async () => {
		const previous = process.env.FRONTEND_MODE;

		process.env.FRONTEND_MODE = 'react';

		try {
			const kernel = createHttpKernel(createKernelDependencies());

			const handler = kernel.route(async () => new Response('json-slow', { status: 429 }), {
				surface: 'web',
				throttle: 'login',
				onThrottled: async () => new Response('html-slow', { status: 429 }),
			});

			const response = await handler(new Request('http://example.test/login'));

			expect(response.status).toBe(429);
			expect(await response.text()).toBe('html-slow');
		} finally {
			restoreEnvVar('FRONTEND_MODE', previous);
		}
	});

	test('web login route keeps JSON 429 for JSON login clients', async () => {
		const previous = process.env.FRONTEND_MODE;

		process.env.FRONTEND_MODE = 'react';

		try {
			const kernel = createHttpKernel(createKernelDependencies());

			const handler = kernel.route(async () => new Response('json-slow', { status: 429 }), {
				surface: 'web',
				throttle: 'login',
				onThrottled: async () => new Response('html-slow', { status: 429 }),
			});

			const response = await handler(
				new Request('http://example.test/login', {
					headers: { accept: 'application/json' },
				}),
			);

			expect(response.status).toBe(429);
			expect(await response.text()).toBe('json-slow');
		} finally {
			restoreEnvVar('FRONTEND_MODE', previous);
		}
	});

	test('wrapSigned rejects unsigned URLs and allows valid ones', async () => {
		const previousMode = process.env.FRONTEND_MODE;

		const previousSecret = process.env.SIGNED_URL_SECRET;

		process.env.FRONTEND_MODE = 'react';
		process.env.SIGNED_URL_SECRET = 'test-signed-url-secret';

		try {
			const kernel = createHttpKernel(createKernelDependencies());

			const handler = kernel.route(
				kernel.route(async () => new Response('ok'), { signed: true }),
				{ surface: 'web' },
			);

			const unsigned = await handler(new Request('http://example.test/reset-password'));

			expect(unsigned.status).toBe(403);
			expect(await unsigned.text()).toContain('Invalid or expired signed URL.');

			const signed = await handler(
				new Request(
					`http://example.test${temporarySignedUrl('/reset-password', 120, { email: 'a@strata.test' }, requireConfiguredSecret(['SIGNED_URL_SECRET', 'SESSION_SECRET', 'OAUTH_STATE_SECRET'], 'signed-url-secret', process.env))}`,
				),
			);

			expect(signed.status).toBe(200);
		} finally {
			restoreEnvVar('FRONTEND_MODE', previousMode);
			restoreEnvVar('SIGNED_URL_SECRET', previousSecret);
		}
	});

	test('wrapWebGuest redirects signed-in users and lets guests through', async () => {
		const previous = process.env.FRONTEND_MODE;

		process.env.FRONTEND_MODE = 'react';

		try {
			const kernel = createHttpKernel(createKernelDependencies());

			const handler = kernel.route(async () => new Response('login'), {
				surface: 'web',
				auth: 'guest',
			});

			const guest = await handler(new Request('http://example.test/login'));

			expect(guest.status).toBe(200);
			expect(await guest.text()).toBe('login');

			const signedIn = await handler(
				new Request('http://example.test/login', {
					headers: { 'x-authenticated-user-id': '1' },
				}),
			);

			expect(signedIn.status).toBe(302);
			expect(signedIn.headers.get('Location')).toBe('/');
		} finally {
			restoreEnvVar('FRONTEND_MODE', previous);
		}
	});

	test('wrapWebGuest accepts an async home resolver', async () => {
		const previous = process.env.FRONTEND_MODE;

		process.env.FRONTEND_MODE = 'react';

		try {
			const kernel = createHttpKernel(createKernelDependencies());

			const handler = kernel.route(async () => new Response('login'), {
				surface: 'web',
				auth: 'guest',
				home: async (user) => {
					return `/organizations/${user.id}`;
				},
			});

			const signedIn = await handler(
				new Request('http://example.test/login', {
					headers: { 'x-authenticated-user-id': '7' },
				}),
			);

			expect(signedIn.status).toBe(302);
			expect(signedIn.headers.get('Location')).toBe('/organizations/7');
		} finally {
			restoreEnvVar('FRONTEND_MODE', previous);
		}
	});

	test('wrapWebGuest sends unverified sessions to the verify notice', async () => {
		const previousMode = process.env.FRONTEND_MODE;

		const previousVerify = process.env.FEATURE_EMAIL_VERIFICATION;

		process.env.FRONTEND_MODE = 'react';
		process.env.FEATURE_EMAIL_VERIFICATION = 'true';

		try {
			const kernel = createHttpKernel(createKernelDependencies());

			const handler = kernel.route(async () => new Response('login'), {
				surface: 'web',
				auth: 'guest',
			});

			const unverified = await handler(
				new Request('http://example.test/login', {
					headers: {
						'x-authenticated-user-id': '9',
						'x-authenticated-email-verified': 'false',
					},
				}),
			);

			expect(unverified.status).toBe(302);
			expect(unverified.headers.get('Location')).toBe('/email/verify');
			expect(unverified.headers.get('Set-Cookie') ?? '').not.toContain('strata_intended=');
		} finally {
			restoreEnvVar('FRONTEND_MODE', previousMode);
			restoreEnvVar('FEATURE_EMAIL_VERIFICATION', previousVerify);
		}
	});

	test('wrapWebAuthenticated redirects unverified HTML users when verification is required', async () => {
		const previousMode = process.env.FRONTEND_MODE;

		const previousVerify = process.env.FEATURE_EMAIL_VERIFICATION;

		process.env.FRONTEND_MODE = 'react';
		process.env.FEATURE_EMAIL_VERIFICATION = 'true';

		try {
			const kernel = createHttpKernel(createKernelDependencies());

			const handler = kernel.route(async () => new Response('ok'), {
				surface: 'web',
				auth: 'verified',
			});

			const unverified = await handler(
				new Request('http://example.test/organizations', {
					headers: {
						'x-authenticated-user-id': '9',
						'x-authenticated-email-verified': 'false',
					},
				}),
			);

			expect(unverified.status).toBe(302);
			expect(unverified.headers.get('Location')).toBe('/email/verify');
			expect(
				(unverified.headers.getSetCookie?.() ?? [unverified.headers.get('Set-Cookie') ?? '']).some(
					(cookie) => cookie.includes('strata_intended='),
				),
			).toBe(true);

			const verified = await handler(
				new Request('http://example.test/organizations', {
					headers: {
						'x-authenticated-user-id': '1',
						'x-authenticated-email-verified': 'true',
					},
				}),
			);

			expect(verified.status).toBe(200);
		} finally {
			restoreEnvVar('FRONTEND_MODE', previousMode);
			restoreEnvVar('FEATURE_EMAIL_VERIFICATION', previousVerify);
		}
	});

	test('wrapWebPasswordConfirm redirects HTML and returns JSON 423 until confirmed', async () => {
		const previous = process.env.FRONTEND_MODE;

		process.env.FRONTEND_MODE = 'react';

		try {
			const kernel = createHttpKernel(createKernelDependencies());

			const handler = kernel.route(async () => new Response('ok'), {
				surface: 'web',
				auth: 'verified',
				passwordConfirm: true,
			});

			const unconfirmed = await handler(
				new Request('http://example.test/account/export', {
					headers: { 'x-authenticated-user-id': '1' },
				}),
			);

			expect(unconfirmed.status).toBe(302);
			expect(unconfirmed.headers.get('Location')).toBe(
				'/confirm-password?redirect=%2Faccount%2Fexport',
			);

			const jsonUnconfirmed = await handler(
				new Request('http://example.test/account/export', {
					headers: {
						accept: 'application/json',
						'x-authenticated-user-id': '1',
					},
				}),
			);

			expect(jsonUnconfirmed.status).toBe(423);
			expect(await jsonUnconfirmed.json()).toEqual({
				error: 'Password confirmation required.',
			});

			const confirmed = await handler(
				new Request('http://example.test/account/export', {
					headers: {
						'x-authenticated-user-id': '1',
						cookie: createPasswordConfirmCookie(
							1,
							0,
							passwordConfirmOptionsFromEnvironment(process.env),
						),
					},
				}),
			);

			expect(confirmed.status).toBe(200);
			expect(await confirmed.text()).toBe('ok');
		} finally {
			restoreEnvVar('FRONTEND_MODE', previous);
		}
	});

	test('wrapVerified returns JSON 403 for unverified API users', async () => {
		const previous = process.env.FEATURE_EMAIL_VERIFICATION;

		process.env.FEATURE_EMAIL_VERIFICATION = 'true';

		try {
			const kernel = createHttpKernel(createKernelDependencies());

			const handler = kernel.route(async () => Response.json({ ok: true }), { auth: 'verified' });

			const unverified = await handler(
				new Request('http://example.test/api/v1/organizations', {
					headers: {
						accept: 'application/json',
						'x-authenticated-user-id': '9',
						'x-authenticated-email-verified': 'false',
					},
				}),
			);

			expect(unverified.status).toBe(403);
			expect(await unverified.json()).toEqual({
				error: 'Your email address is not verified.',
			});
		} finally {
			restoreEnvVar('FEATURE_EMAIL_VERIFICATION', previous);
		}
	});

	test('wrapAuthenticated applies require-auth middleware', async () => {
		const kernel = createHttpKernel(createKernelDependencies());

		const handler = kernel.route(async () => Response.json({ ok: true }), { auth: 'required' });

		const response = await handler(new Request('http://example.test/protected'));

		expect(response.status).toBe(401);
	});

	test('wrapAbility rejects guests before ability checks', async () => {
		const dependencies = createKernelDependencies();

		dependencies.container.set(CORE_ABILITY_CHECKER_TOKEN, {
			requireAbility: () => {
				throw new ForbiddenError('Token ability required.');
			},
			tokenCan: () => false,
		});

		const kernel = createHttpKernel(dependencies);

		const handler = kernel.route(async () => Response.json({ ok: true }), {
			auth: 'required',
			ability: 'projects:delete',
		});

		const guestResponse = await handler(new Request('http://example.test/projects/1'));

		expect(guestResponse.status).toBe(401);
	});
});

for (const views of ['without HTTP persistence options', 'with explicit views features'] as const) {
	test(`web error boundaries redact production errors ${views}`, async () => {
		const config = new ConfigStore();

		const dependencies = createKernelDependencies(config);

		if (views === 'with explicit views features') {
			// Views and production come only from the HTTP options the caller passes.
			const http = dependencies.container.resolve(HTTP_PERSISTENCE_OPTIONS);

			dependencies.container.set(
				HTTP_PERSISTENCE_OPTIONS,
				Object.freeze({
					...http,
					production: true,
					features: {
						emailVerificationRequired: false,
						publicReadsEnabled: false,
						etagEnabled: true,
						...http.features,
						viewsEnabled: true,
					},
				}),
			);
		} else {
			// Without HTTP options the kernel assumes production and has no views.
			dependencies.container = new ServiceContainer();
			dependencies.container.set(CORE_CONFIG_TOKEN, config);
		}

		const { CORE_WEB_ERROR_VIEW_TOKEN } = await import('@getstrata/core/view/tokens');

		dependencies.container.set(
			CORE_WEB_ERROR_VIEW_TOKEN,
			async (input) => `<html>fixture error view: ${input.message}</html>`,
		);
		const kernel = createHttpKernel(dependencies);

		const { withMiddleware } = await import('@getstrata/core/http/routeMiddleware');

		const handler = withMiddleware(...kernel.globalMiddleware('web'))(async () => {
			throw new Error('private backend credential');
		});

		try {
			const response = await handler(
				new Request('https://fixture.example/', { headers: { accept: 'text/html' } }),
			);

			expect(response.status).toBe(500);
			const body = await response.text();

			if (views === 'with explicit views features') {
				expect(body).toContain('fixture error view');
			} else {
				expect(JSON.parse(body)).toEqual({ error: 'Internal server error.' });
			}

			expect(body).not.toContain('private backend credential');
		} finally {
			kernel.dispose();
		}
	});
}
