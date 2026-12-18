import { describe, expect, test } from 'bun:test';

import type { AbilityChecker } from '@getstrata/core/auth/abilityChecker';
import { runWithAuthUser } from '@getstrata/core/auth/authContext';
import { passwordConfirmOptionsFromEnvironment } from '@getstrata/core/auth/passwordConfirmCookie';
import { ForbiddenError } from '@getstrata/core/errors/http';
import { createBodySizeLimitMiddleware } from '@getstrata/core/http/bodySizeLimitMiddleware';
import { createCsrfMiddleware } from '@getstrata/core/http/csrfMiddleware';
import {
	createCsrfTokenCookie,
	csrfTokenOptionsFromEnvironment,
} from '@getstrata/core/http/csrfToken';
import { createFlashMiddleware } from '@getstrata/core/http/flashMiddleware';
import { createFlashCookie } from '@getstrata/core/http/flashSession';
import {
	applyMiddlewareToRoutes,
	composeMiddleware,
	type Middleware,
} from '@getstrata/core/http/middleware';
import { currentRequestMeta } from '@getstrata/core/http/requestMetaContext';
import { createRequireAbilityMiddleware } from '@getstrata/core/http/requireAbilityMiddleware';
import { createRequirePasswordConfirmMiddleware } from '@getstrata/core/http/requirePasswordConfirmMiddleware';

describe('bodySizeLimitMiddleware error propagation', () => {
	test('rethrows handler failures that are unrelated to the body limit', async () => {
		const failure = new Error('handler exploded');

		await expect(
			createBodySizeLimitMiddleware(1024)(
				new Request('http://example.test/projects', {
					method: 'POST',
					headers: { 'content-length': '2' },
					body: '{}',
				}),
				async () => {
					throw failure;
				},
			),
		).rejects.toBe(failure);
	});
});

describe('csrfMiddleware token configuration', () => {
	test('refuses to mint or verify tokens without explicit token configuration', async () => {
		const middleware = createCsrfMiddleware({});

		let reached = false;

		const missing = new TypeError('Explicit CSRF token configuration is required.');

		const read = await middleware(
			new Request('http://example.test/about'),
			async () => new Response('no form'),
		);

		expect(read.headers.has('set-cookie')).toBe(false);
		await expect(
			middleware(new Request('http://example.test/login'), async () => {
				currentRequestMeta().resolveCsrfToken?.();
				reached = true;

				return new Response('form');
			}),
		).rejects.toThrow(missing);
		await expect(
			middleware(new Request('http://example.test/login', { method: 'POST' }), async () => {
				reached = true;

				return new Response('accepted');
			}),
		).rejects.toThrow(missing);
		expect(reached).toBe(false);
	});

	test('reads only the documented _token field and refuses the removed _csrf field', async () => {
		const options = csrfTokenOptionsFromEnvironment(process.env);

		const { token, cookie } = createCsrfTokenCookie(options);

		const middleware = createCsrfMiddleware({ token: options });

		const submit = (fields: Record<string, string>) =>
			middleware(
				new Request('http://example.test/projects', {
					method: 'POST',
					headers: {
						cookie: cookie.split(';')[0] ?? '',
						'content-type': 'application/x-www-form-urlencoded',
						origin: 'http://example.test',
					},
					body: new URLSearchParams({ ...fields, name: 'Acme' }),
				}),
				async () => new Response('created', { status: 201 }),
			);

		await expect(submit({ _token: '  ', _csrf: ` ${token} ` })).rejects.toBeInstanceOf(
			ForbiddenError,
		);
		await expect(submit({ _csrf: token })).rejects.toBeInstanceOf(ForbiddenError);
		expect((await submit({ _token: ` ${token} ` })).status).toBe(201);
	});
});

describe('flashMiddleware', () => {
	test('exposes a valid flash to the handler and clears its cookie afterwards', async () => {
		const options = Object.freeze({
			cookieName: 'test_flash',
			secret: 'flash-middleware-secret-at-least-32-chars',
			production: true,
		});

		const pair = createFlashCookie({ level: 'success', message: 'Saved.' }, options).split(';')[0];

		let seen: unknown;

		const response = await createFlashMiddleware(options)(
			new Request('http://example.test/projects', { headers: { cookie: pair ?? '' } }),
			async () => {
				seen = currentRequestMeta().flash;

				return new Response('page', { status: 200, headers: { 'x-page': 'projects' } });
			},
		);

		expect(seen).toEqual({ level: 'success', message: 'Saved.' });
		expect(response.headers.get('x-page')).toBe('projects');
		expect(await response.text()).toBe('page');
		expect(response.headers.get('set-cookie')).toBe(
			'__Host-test_flash=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0; Secure',
		);
	});
});

describe('composeMiddleware holes', () => {
	test('a missing middleware slot falls through to the route handler', async () => {
		const calls: string[] = [];

		const first: Middleware = async (_request, next) => {
			calls.push('first');

			return await next();
		};

		const handler = composeMiddleware(
			first,
			undefined as never,
		)(async () => {
			calls.push('handler');

			return new Response('done');
		});

		const response = await handler(new Request('http://example.test/'));

		expect(await response.text()).toBe('done');
		expect(calls).toEqual(['first', 'handler']);
	});

	test('a handler that returns no Response fails naming the route instead of an empty 200', async () => {
		const routes = applyMiddlewareToRoutes(
			{
				'/plain/:id': async () => ({ ok: true }) as never,
				'/missing': async () => undefined as never,
			},
			[],
		);

		await expect(routes['/plain/:id'](new Request('http://example.test/plain/1'))).rejects.toThrow(
			'The handler for /plain/:id returned object instead of a Response.',
		);
		await expect(routes['/missing'](new Request('http://example.test/missing'))).rejects.toThrow(
			'The handler for /missing returned undefined instead of a Response.',
		);
		await expect(
			composeMiddleware()(async () => null as never)(new Request('http://example.test/')),
		).rejects.toThrow('The handler for unknown route returned null instead of a Response.');
	});

	test('a hole in a sparse middleware list is skipped, never ending the chain early', async () => {
		const order: string[] = [];

		const sparse: Middleware[] = [];

		sparse[1] = async (_request, next) => {
			order.push('after-hole');

			return await next();
		};

		const response = await composeMiddleware(...sparse)(async () => new Response('ok'))(
			new Request('http://example.test/'),
		);

		expect(await response.text()).toBe('ok');
		expect(order).toEqual(['after-hole']);
	});
});

describe('requireAbilityMiddleware error paths', () => {
	const denying: AbilityChecker = {
		tokenCan: () => false,
		requireAbility() {
			throw new ForbiddenError('Token ability required.');
		},
	};

	test('browser requests rethrow denials for the HTML error page when views are enabled', async () => {
		const middleware = createRequireAbilityMiddleware(denying, true)('projects:delete');

		await expect(
			runWithAuthUser({ isActive: true, authVersion: 0, id: 1 }, () =>
				middleware(
					new Request('http://example.test/projects/1', { headers: { accept: 'text/html' } }),
					async () => new Response('must not run'),
				),
			),
		).rejects.toThrow(new ForbiddenError('Token ability required.'));
	});

	test('non-authorization checker failures propagate unchanged', async () => {
		const failure = new Error('ability catalog offline');

		const middleware = createRequireAbilityMiddleware(
			{
				tokenCan: () => false,
				requireAbility() {
					throw failure;
				},
			},
			false,
		)('projects:delete');

		await expect(
			runWithAuthUser({ isActive: true, authVersion: 0, id: 1 }, () =>
				middleware(
					new Request('http://example.test/api/projects/1'),
					async () => new Response('must not run'),
				),
			),
		).rejects.toBe(failure);
	});
});

describe('requirePasswordConfirmMiddleware guests', () => {
	test('uses the configured safe fallback after a non-GET request', async () => {
		const options = {
			...passwordConfirmOptionsFromEnvironment(process.env),
			fallbackPath: '/account/mfa',
		};

		const response = await runWithAuthUser(
			{ isActive: true, authVersion: 0, id: 1, role: 'member' },
			() =>
				createRequirePasswordConfirmMiddleware(options)(
					new Request('http://example.test/account/mfa', { method: 'POST' }),
					async () => new Response('must not run'),
				),
		);

		expect(response.status).toBe(302);
		expect(response.headers.get('location')).toBe('/confirm-password?redirect=%2Faccount%2Fmfa');

		const unsafe = await runWithAuthUser(
			{ isActive: true, authVersion: 0, id: 1, role: 'member' },
			() =>
				createRequirePasswordConfirmMiddleware({ ...options, fallbackPath: '//example.net' })(
					new Request('http://example.test/account/mfa', { method: 'POST' }),
					async () => new Response('must not run'),
				),
		);

		expect(unsafe.headers.get('location')).toBe('/confirm-password?redirect=%2F');
	});

	test('redirects unauthenticated browser requests to the login page', async () => {
		const response = await runWithAuthUser(null, () =>
			createRequirePasswordConfirmMiddleware(passwordConfirmOptionsFromEnvironment(process.env))(
				new Request('http://example.test/settings/security', {
					headers: { accept: 'text/html' },
				}),
				async () => new Response('must not run'),
			),
		);

		expect(response.status).toBe(302);
		expect(response.headers.get('location')).toBe('/login');
	});
});
