import { describe, expect, test } from 'bun:test';

import type { AbilityChecker } from '#core/auth/abilityChecker';
import { type AuthUser, runWithAuthUser } from '#core/auth/authContext';
import { absentAuth, AuthManager } from '#core/auth/guard';
import { intendedUrlCookieOptionsFromEnvironment } from '#core/auth/intendedUrlCookie';
import { passwordConfirmOptionsFromEnvironment } from '#core/auth/passwordConfirmCookie';
import { PolicyGate } from '#core/auth/policy';
import { ForbiddenError } from '#core/errors/http';
import { createAuthorizeMiddleware } from '#core/http/authorizeMiddleware';
import { createCsrfTokenCookie, csrfTokenOptionsFromEnvironment } from '#core/http/csrfToken';
import { createFlashMiddleware } from '#core/http/flashMiddleware';
import { createFlashCookie } from '#core/http/flashSession';
import { composeMiddleware, type Middleware } from '#core/http/middleware';
import { currentRequestMeta, runWithRequestMeta } from '#core/http/requestMetaContext';
import { createRequireAbilityMiddleware } from '#core/http/requireAbilityMiddleware';
import { createRequireAuthMiddleware } from '#core/http/requireAuthMiddleware';
import { createRequireGlobalAdminMiddleware } from '#core/http/requireGlobalAdminMiddleware';
import { createRequirePasswordConfirmMiddleware } from '#core/http/requirePasswordConfirmMiddleware';
import { createRequireVerifiedMiddleware } from '#core/http/requireVerifiedMiddleware';

import { bodyLimit } from '../helpers/bodyLimit';
import { csrfProtection } from '../helpers/csrf';

describe('bodySizeLimitMiddleware error propagation', () => {
	test('rethrows handler failures that are unrelated to the body limit', async () => {
		const failure = new Error('handler exploded');

		await expect(
			bodyLimit(1024)(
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

describe('CSRF token configuration', () => {
	test('refuses to mint or verify tokens without explicit token configuration', async () => {
		const middleware = csrfProtection({});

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

	test('reads the CSRF token only from the _token field', async () => {
		const options = csrfTokenOptionsFromEnvironment(process.env);

		const { token, cookie } = createCsrfTokenCookie(options);

		const middleware = csrfProtection({ token: options });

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

		await expect(submit({ _token: '  ', csrf_token: ` ${token} ` })).rejects.toBeInstanceOf(
			ForbiddenError,
		);
		await expect(submit({ csrf_token: token })).rejects.toBeInstanceOf(ForbiddenError);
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
		const call = (routeTemplate: string, result: unknown) =>
			runWithRequestMeta({ ...currentRequestMeta(), routeTemplate }, () =>
				composeMiddleware()(async () => result as never)(new Request('http://example.test/')),
			);

		await expect(call('/plain/:id', { ok: true })).rejects.toThrow(
			'The handler for /plain/:id returned object instead of a Response.',
		);
		await expect(call('/missing', undefined)).rejects.toThrow(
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
		expect(response.headers.get('location')).toBe('/login?redirect=%2Fsettings%2Fsecurity');
	});
});

describe('every admission refusal of a JSON client', () => {
	const auth = new AuthManager({ authenticate: () => absentAuth });

	const member = { id: 4, role: 'member', isActive: true, authVersion: 0 };

	const intended = intendedUrlCookieOptionsFromEnvironment(process.env);

	const refusals: [string, Middleware, AuthUser | null, number, string, string][] = [
		['sign-in', createRequireAuthMiddleware(auth), null, 401, 'Unauthorized', 'unauthorized'],
		[
			'policy',
			createAuthorizeMiddleware(new PolicyGate(), auth, 'fixture', 'view'),
			member,
			403,
			'Forbidden',
			'forbidden',
		],
		[
			'global administrator',
			createRequireGlobalAdminMiddleware(),
			member,
			403,
			'Platform admin access required.',
			'forbidden',
		],
		[
			'verified address',
			createRequireVerifiedMiddleware(auth, true, intended),
			member,
			403,
			'Your email address is not verified.',
			'email_unverified',
		],
	];

	test.each(refusals)(
		'%s: names the reason, is not stored and stops the request',
		async (_name, middleware, user, status, error, code) => {
			let handled = false;

			const handle = () =>
				middleware(
					new Request('https://app.example.test/private', {
						headers: { accept: 'application/json' },
					}),
					async () => {
						handled = true;

						return new Response('must not run');
					},
				);

			const response = await (user ? runWithAuthUser(user, handle) : handle());

			expect(response.status).toBe(status);
			expect(await response.json()).toEqual({ error, code });
			expect(response.headers.get('cache-control')).toBe('no-store');
			expect(handled).toBe(false);
		},
	);

	test('an admitted request takes no cache policy from the admission', async () => {
		const response = await runWithAuthUser({ ...member, role: 'admin' }, () =>
			createRequireGlobalAdminMiddleware()(
				new Request('https://app.example.test/private'),
				async () => new Response('admitted'),
			),
		);

		expect(response.status).toBe(200);
		expect(response.headers.get('cache-control')).toBeNull();
	});
});
