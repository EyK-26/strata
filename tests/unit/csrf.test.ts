import { describe, expect, test } from 'bun:test';

import { runWithAuthContext } from '@getstrata/core/auth/authContext';
import { ForbiddenError } from '@getstrata/core/errors/http';
import {
	createCsrfMiddleware,
	csrfMiddlewareOptionsFromEnvironment,
} from '@getstrata/core/http/csrfMiddleware';
import {
	createCsrfTokenCookie,
	csrfCookieName,
	csrfTokenOptionsFromEnvironment,
	resolveCsrfToken,
	resolveCsrfTokenForRequest,
	verifyCsrfToken,
} from '@getstrata/core/http/csrfToken';
import { currentRequestMeta, runWithRequestMeta } from '@getstrata/core/http/requestMetaContext';
import { appCookieName } from '@getstrata/core/runtime/appKeyPrefix';

import { restoreEnvVar } from '../helpers/restoreEnv';

describe('csrfToken', () => {
	test('creates and verifies a csrf token', () => {
		const { token, cookie } = createCsrfTokenCookie(csrfTokenOptionsFromEnvironment(process.env));

		const request = new Request('http://example.test/login', {
			headers: { cookie: cookie.split(';')[0] ?? '' },
		});

		expect(cookie).toContain('HttpOnly');
		expect(cookie).toContain('SameSite=Lax');
		expect(cookie).not.toContain('SameSite=None');
		expect(verifyCsrfToken(request, token, csrfTokenOptionsFromEnvironment(process.env))).toBe(
			true,
		);
		expect(
			verifyCsrfToken(request, 'wrong-token', csrfTokenOptionsFromEnvironment(process.env)),
		).toBe(false);
	});

	test('resolveCsrfToken reuses a valid cookie token', () => {
		const created = createCsrfTokenCookie(csrfTokenOptionsFromEnvironment(process.env));

		const request = new Request('http://example.test/', {
			headers: { cookie: created.cookie.split(';')[0] ?? '' },
		});

		expect(resolveCsrfToken(request, csrfTokenOptionsFromEnvironment(process.env)).token).toBe(
			created.token,
		);
	});

	test('marks the CSRF cookie Secure in production', () => {
		const previousEnv = process.env.APP_ENV;

		const previousSecret = process.env.SESSION_SECRET;

		process.env.APP_ENV = 'production';
		process.env.SESSION_SECRET = 'production-csrf-secret-at-least-32-chars';

		try {
			expect(createCsrfTokenCookie(csrfTokenOptionsFromEnvironment(process.env)).cookie).toContain(
				'; Secure',
			);
		} finally {
			restoreEnvVar('APP_ENV', previousEnv);
			restoreEnvVar('SESSION_SECRET', previousSecret);
		}
	});

	test('defaults to the namespaced CSRF cookie', () => {
		const previous = process.env.CSRF_COOKIE_NAME;

		delete process.env.CSRF_COOKIE_NAME;

		try {
			expect(csrfCookieName(csrfTokenOptionsFromEnvironment(process.env))).toBe(
				appCookieName('csrf'),
			);
			expect(createCsrfTokenCookie(csrfTokenOptionsFromEnvironment(process.env)).cookie).toContain(
				`${appCookieName('csrf')}=`,
			);
		} finally {
			restoreEnvVar('CSRF_COOKIE_NAME', previous);
		}
	});

	test('overrides the CSRF cookie name from CSRF_COOKIE_NAME', () => {
		const previous = process.env.CSRF_COOKIE_NAME;

		process.env.CSRF_COOKIE_NAME = 'hiring_csrf';

		try {
			expect(csrfCookieName(csrfTokenOptionsFromEnvironment(process.env))).toBe('hiring_csrf');
			const created = createCsrfTokenCookie(csrfTokenOptionsFromEnvironment(process.env));

			expect(created.cookie).toContain('hiring_csrf=');
			expect(created.cookie).not.toContain(`${appCookieName('csrf')}=`);

			const request = new Request('http://example.test/', {
				headers: { cookie: created.cookie.split(';')[0] ?? '' },
			});

			expect(
				verifyCsrfToken(request, created.token, csrfTokenOptionsFromEnvironment(process.env)),
			).toBe(true);
		} finally {
			restoreEnvVar('CSRF_COOKIE_NAME', previous);
		}
	});
});

describe('createCsrfMiddleware', () => {
	test('allows safe methods without minting an unused csrf cookie', async () => {
		const middleware = createCsrfMiddleware(csrfMiddlewareOptionsFromEnvironment(process.env));

		const response = await middleware(
			new Request('http://example.test/login'),
			async () => new Response('ok'),
		);

		expect(response.status).toBe(200);
		expect(response.headers.get('set-cookie')).toBeNull();
	});

	test('rejects mutating requests without a csrf token', async () => {
		const middleware = createCsrfMiddleware(csrfMiddlewareOptionsFromEnvironment(process.env));

		const { cookie } = createCsrfTokenCookie(csrfTokenOptionsFromEnvironment(process.env));

		await expect(
			middleware(
				new Request('http://example.test/login', {
					method: 'POST',
					headers: { cookie: cookie.split(';')[0] ?? '' },
				}),
				async () => new Response('ok'),
			),
		).rejects.toThrow(ForbiddenError);
	});

	test('accepts mutating requests with matching form token', async () => {
		const middleware = createCsrfMiddleware(csrfMiddlewareOptionsFromEnvironment(process.env));

		const { token, cookie } = createCsrfTokenCookie(csrfTokenOptionsFromEnvironment(process.env));

		const body = new URLSearchParams({ _token: token, name: 'Acme' });

		const response = await middleware(
			new Request('http://example.test/login', {
				method: 'POST',
				headers: {
					cookie: cookie.split(';')[0] ?? '',
					'content-type': 'application/x-www-form-urlencoded',
					origin: 'http://example.test',
				},
				body,
			}),
			async () => new Response('created', { status: 302 }),
		);

		expect(response.status).toBe(302);
	});

	test('successful bearer or basic skips CSRF', async () => {
		const middleware = createCsrfMiddleware(csrfMiddlewareOptionsFromEnvironment(process.env));

		const bearer = await runWithAuthContext(
			{ isActive: true, authVersion: 0, id: 9 },
			'bearer',
			() =>
				middleware(
					new Request('http://example.test/api/applications', {
						method: 'POST',
						headers: {
							authorization: 'Bearer hiring-token',
							origin: 'https://spa.example',
						},
					}),
					async () => new Response('ok'),
				),
		);

		const basic = await runWithAuthContext({ isActive: true, authVersion: 0, id: 9 }, 'basic', () =>
			middleware(
				new Request('http://example.test/api/applications', {
					method: 'POST',
					headers: { authorization: `Basic ${Buffer.from('a:b').toString('base64')}` },
				}),
				async () => new Response('ok'),
			),
		);

		expect(bearer.status).toBe(200);
		expect(basic.status).toBe(200);
	});

	test('failed Bearer header does not skip CSRF when credentialSource is null', async () => {
		const middleware = createCsrfMiddleware(csrfMiddlewareOptionsFromEnvironment(process.env));

		await expect(
			runWithAuthContext(null, null, () =>
				middleware(
					new Request('http://example.test/login', { method: 'POST' }),
					async () => new Response('ok'),
				),
			),
		).rejects.toThrow(ForbiddenError);

		await expect(
			runWithAuthContext(null, null, () =>
				middleware(
					new Request('http://example.test/login', {
						method: 'POST',
						headers: {
							authorization: 'Bearer garbage',
							cookie: 'strata_session=looks-like-a-session',
						},
					}),
					async () => new Response('ok'),
				),
			),
		).rejects.toThrow(ForbiddenError);
	});

	for (const path of ['/auth/saml/acs', '/billing/webhooks/stripe', '/scim/v2/Users', '/sso/acs']) {
		test(`product path ${path} requires an explicit CSRF exemption`, async () => {
			const request = new Request(`http://example.test${path}`, { method: 'POST' });

			await expect(
				createCsrfMiddleware(csrfMiddlewareOptionsFromEnvironment(process.env))(
					request,
					async () => new Response('must not run'),
				),
			).rejects.toThrow(ForbiddenError);
			const response = await createCsrfMiddleware({
				...csrfMiddlewareOptionsFromEnvironment(process.env),
				exempt: true,
			})(request, async () => new Response('explicit protocol route'));

			expect(response.status).toBe(200);
			expect(response.headers.getSetCookie()).toEqual([]);
		});
	}

	test('rejects guest mutating requests without a csrf token', async () => {
		const middleware = createCsrfMiddleware(csrfMiddlewareOptionsFromEnvironment(process.env));

		await expect(
			middleware(
				new Request('http://example.test/api/v1/auth/login', { method: 'POST' }),
				async () => new Response('ok'),
			),
		).rejects.toThrow(ForbiddenError);
	});

	test('accepts guest JSON mutating requests with a matching CSRF header', async () => {
		const middleware = createCsrfMiddleware(csrfMiddlewareOptionsFromEnvironment(process.env));

		const { token, cookie } = createCsrfTokenCookie(csrfTokenOptionsFromEnvironment(process.env));

		const response = await middleware(
			new Request('http://example.test/api/v1/auth/login', {
				method: 'POST',
				headers: {
					cookie: cookie.split(';')[0] ?? '',
					'x-csrf-token': token,
					'content-type': 'application/json',
					origin: 'http://example.test',
				},
				body: JSON.stringify({ email: 'demo@example.com' }),
			}),
			async () => new Response('ok'),
		);

		expect(response.status).toBe(200);
	});

	test('rejects a foreign Origin on cookie mutating requests after CSRF verifies', async () => {
		const middleware = createCsrfMiddleware(csrfMiddlewareOptionsFromEnvironment(process.env));

		const { token, cookie } = createCsrfTokenCookie(csrfTokenOptionsFromEnvironment(process.env));

		await expect(
			middleware(
				new Request('http://example.test/api/v1/auth/login', {
					method: 'POST',
					headers: {
						cookie: cookie.split(';')[0] ?? '',
						'x-csrf-token': token,
						origin: 'https://evil.example',
						'content-type': 'application/json',
					},
					body: JSON.stringify({ email: 'demo@example.com', password: 'x' }),
				}),
				async () => new Response('ok'),
			),
		).rejects.toThrow('Cross-site cookie requests are not allowed.');
	});

	test('rejects an unparsable Origin on cookie mutating requests', async () => {
		const middleware = createCsrfMiddleware(csrfMiddlewareOptionsFromEnvironment(process.env));

		const { token, cookie } = createCsrfTokenCookie(csrfTokenOptionsFromEnvironment(process.env));

		await expect(
			middleware(
				new Request('http://example.test/api/v1/auth/login', {
					method: 'POST',
					headers: {
						cookie: cookie.split(';')[0] ?? '',
						'x-csrf-token': token,
						origin: 'not a url',
						'content-type': 'application/json',
					},
					body: JSON.stringify({ email: 'demo@example.com' }),
				}),
				async () => new Response('ok'),
			),
		).rejects.toThrow('Cross-site cookie requests are not allowed.');
	});

	test('allows a same-origin Origin after CSRF verifies', async () => {
		const middleware = createCsrfMiddleware(csrfMiddlewareOptionsFromEnvironment(process.env));

		const { token, cookie } = createCsrfTokenCookie(csrfTokenOptionsFromEnvironment(process.env));

		const response = await middleware(
			new Request('http://example.test/api/v1/auth/login', {
				method: 'POST',
				headers: {
					cookie: cookie.split(';')[0] ?? '',
					'x-csrf-token': token,
					origin: 'http://example.test',
					'content-type': 'application/json',
				},
				body: JSON.stringify({ email: 'demo@example.com' }),
			}),
			async () => new Response('ok'),
		);

		expect(response.status).toBe(200);
	});

	test('rejects a missing Origin on cookie mutating requests after CSRF verifies', async () => {
		const middleware = createCsrfMiddleware(csrfMiddlewareOptionsFromEnvironment(process.env));

		const { token, cookie } = createCsrfTokenCookie(csrfTokenOptionsFromEnvironment(process.env));

		await expect(
			middleware(
				new Request('http://example.test/api/v1/auth/login', {
					method: 'POST',
					headers: {
						cookie: cookie.split(';')[0] ?? '',
						'x-csrf-token': token,
						'content-type': 'application/json',
					},
					body: JSON.stringify({ email: 'demo@example.com' }),
				}),
				async () => new Response('ok'),
			),
		).rejects.toThrow('Cross-site cookie requests are not allowed.');
	});

	test('does not require Origin on GET', async () => {
		const middleware = createCsrfMiddleware(csrfMiddlewareOptionsFromEnvironment(process.env));

		const response = await middleware(
			new Request('http://example.test/login'),
			async () => new Response('ok'),
		);

		expect(response.status).toBe(200);
	});

	test('requires a token after cookie login', async () => {
		const middleware = createCsrfMiddleware(csrfMiddlewareOptionsFromEnvironment(process.env));

		await expect(
			runWithAuthContext({ isActive: true, authVersion: 0, id: 3 }, 'session', () =>
				middleware(
					new Request('http://example.test/api/v1/auth/logout', { method: 'POST' }),
					async () => new Response('ok'),
				),
			),
		).rejects.toThrow(ForbiddenError);
	});

	test('nested GET CSRF reuses the first issued token instead of minting a second cookie', async () => {
		const middleware = createCsrfMiddleware(csrfMiddlewareOptionsFromEnvironment(process.env));

		const request = new Request('http://example.test/api/v1/auth/csrf');

		const response = await runWithRequestMeta({ ipAddress: null, userAgent: null }, async () =>
			middleware(request, async () =>
				middleware(request, async () =>
					Response.json({
						token: resolveCsrfTokenForRequest(
							request,
							csrfTokenOptionsFromEnvironment(process.env),
						),
					}),
				),
			),
		);

		const cookies = response.headers.getSetCookie().filter((item) => item.includes('csrf='));

		expect(cookies).toHaveLength(1);
		const cookiePair = cookies[0]?.split(';')[0] ?? '';

		const cookieToken = decodeURIComponent(cookiePair.slice(cookiePair.indexOf('=') + 1));

		const body = (await response.json()) as { token: string };

		expect(body.token).toBe(cookieToken);
		expect(
			verifyCsrfToken(
				new Request('http://example.test/', { headers: { cookie: cookiePair } }),
				body.token,
				csrfTokenOptionsFromEnvironment(process.env),
			),
		).toBe(true);
	});

	test('does not skip CSRF for an unused Authorization header', async () => {
		const middleware = createCsrfMiddleware(csrfMiddlewareOptionsFromEnvironment(process.env));

		await expect(
			runWithAuthContext(null, null, () =>
				middleware(
					new Request('http://example.test/login', {
						method: 'POST',
						headers: { authorization: 'Bearer garbage' },
					}),
					async () => new Response('ok'),
				),
			),
		).rejects.toThrow(ForbiddenError);
	});
});

test("GET CSRF scopes the explicit request without mutating or relabeling another request's metadata", async () => {
	const options = csrfMiddlewareOptionsFromEnvironment(process.env);

	const middleware = createCsrfMiddleware(options);

	const policy = csrfTokenOptionsFromEnvironment(process.env);

	const first = createCsrfTokenCookie(policy);

	const second = createCsrfTokenCookie(policy);

	const requestA = new Request('https://app.test/a', {
		headers: { cookie: first.cookie.split(';')[0] ?? '' },
	});

	const requestB = new Request('https://app.test/b');

	const outer = {
		ipAddress: null,
		userAgent: null,
		request: requestB,
		csrfToken: second.token,
		resolveCspNonce: () => 'nonce-b',
		flash: { level: 'info', message: 'flash-b' },
	};

	await runWithRequestMeta(outer, async () => {
		const response = await middleware(requestA, async () => {
			expect(currentRequestMeta().request).toBe(requestA);
			expect(resolveCsrfTokenForRequest(requestA, policy)).toBe(first.token);
			expect(currentRequestMeta().resolveCspNonce).toBeUndefined();
			expect(currentRequestMeta().flash).toBeUndefined();

			return middleware(requestA, async () => {
				expect(currentRequestMeta().request).toBe(requestA);
				expect(currentRequestMeta().csrfToken).toBe(first.token);

				return new Response('ok');
			});
		});

		expect(await response.text()).toBe('ok');
		expect(response.headers.getSetCookie()).toHaveLength(0);
		expect(currentRequestMeta()).toBe(outer);
		expect(outer.csrfToken).toBe(second.token);
		expect(outer.resolveCspNonce()).toBe('nonce-b');
		expect(outer.flash.message).toBe('flash-b');
	});
});
