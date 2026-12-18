import { afterEach, describe, expect, test } from 'bun:test';
import { createHmac } from 'node:crypto';

import {
	clearSessionCookie,
	createSessionCookie,
	createSessionCookieDetails,
	createSessionReader,
	readSession,
	readSessionUserId,
	SESSION_COOKIE,
	SESSION_REMEMBER_TTL_SECONDS,
	SESSION_TTL_SECONDS,
	sessionBrowserCookieName,
	sessionCookieName,
	sessionCookieOptionsFromEnvironment,
	sessionRememberTtlSeconds,
	sessionTtlSeconds,
} from '@getstrata/core/auth/sessionCookie';
import { appCookieName } from '@getstrata/core/runtime/appKeyPrefix';

import { purposeKey } from '../../src/core/security/purposeKey';

describe('sessionCookie', () => {
	test('uses one browser cookie name for production and local session paths', () => {
		expect(sessionBrowserCookieName('shop_session', false)).toBe('shop_session');
		expect(sessionBrowserCookieName('shop_session', true)).toBe('__Host-shop_session');
	});

	const originalAppEnv = process.env.APP_ENV;

	const originalSessionSecret = process.env.SESSION_SECRET;

	const originalOAuthStateSecret = process.env.OAUTH_STATE_SECRET;

	const originalAdminApiToken = process.env.ADMIN_API_TOKEN;

	const originalSessionCookieName = process.env.SESSION_COOKIE_NAME;

	const originalSessionTtl = process.env.SESSION_TTL_SECONDS;

	const originalRememberTtl = process.env.SESSION_REMEMBER_TTL_SECONDS;

	afterEach(() => {
		if (originalAppEnv === undefined) {
			delete process.env.APP_ENV;
		} else {
			process.env.APP_ENV = originalAppEnv;
		}

		if (originalSessionSecret === undefined) {
			delete process.env.SESSION_SECRET;
		} else {
			process.env.SESSION_SECRET = originalSessionSecret;
		}

		if (originalOAuthStateSecret === undefined) {
			delete process.env.OAUTH_STATE_SECRET;
		} else {
			process.env.OAUTH_STATE_SECRET = originalOAuthStateSecret;
		}

		if (originalAdminApiToken === undefined) {
			delete process.env.ADMIN_API_TOKEN;
		} else {
			process.env.ADMIN_API_TOKEN = originalAdminApiToken;
		}

		if (originalSessionCookieName === undefined) {
			delete process.env.SESSION_COOKIE_NAME;
		} else {
			process.env.SESSION_COOKIE_NAME = originalSessionCookieName;
		}

		if (originalSessionTtl === undefined) {
			delete process.env.SESSION_TTL_SECONDS;
		} else {
			process.env.SESSION_TTL_SECONDS = originalSessionTtl;
		}

		if (originalRememberTtl === undefined) {
			delete process.env.SESSION_REMEMBER_TTL_SECONDS;
		} else {
			process.env.SESSION_REMEMBER_TTL_SECONDS = originalRememberTtl;
		}
	});

	test('creates and reads a signed session cookie bound to the account epoch', () => {
		const cookiePair =
			createSessionCookie(
				42,
				{ authVersion: 3 },
				sessionCookieOptionsFromEnvironment(process.env),
			).split(';')[0] ?? '';

		expect(decodeURIComponent(cookiePair)).toMatch(
			new RegExp(`=v2\\.42\\.\\d+\\.${SESSION_TTL_SECONDS}\\.3\\.[0-9a-f]{64}$`),
		);

		const request = new Request('http://example.test/login', {
			headers: {
				cookie: cookiePair,
			},
		});

		expect(readSessionUserId(request, sessionCookieOptionsFromEnvironment(process.env))).toBe(42);
		const session = readSession(request, sessionCookieOptionsFromEnvironment(process.env));

		expect(session?.userId).toBe(42);
		expect(session?.issuedAt).toBeGreaterThan(0);
		expect(session?.authVersion).toBe(3);
	});

	test('createSessionCookieDetails exposes issuedAt, ttl and epoch', () => {
		const details = createSessionCookieDetails(
			11,
			{ authVersion: 0 },
			sessionCookieOptionsFromEnvironment(process.env),
		);

		const cookiePair = details.header.split(';')[0] ?? '';

		const session = readSession(
			new Request('http://example.test/', { headers: { cookie: cookiePair } }),
			sessionCookieOptionsFromEnvironment(process.env),
		);

		expect(details.userId).toBe(11);
		expect(details.authVersion).toBe(0);
		expect(details.ttlSeconds).toBe(sessionTtlSeconds(process.env));
		expect(session).toEqual({ userId: 11, issuedAt: details.issuedAt, authVersion: 0 });

		const remembered = createSessionCookieDetails(
			11,
			{ remember: true, authVersion: 0 },
			sessionCookieOptionsFromEnvironment(process.env),
		);

		expect(remembered.ttlSeconds).toBe(sessionRememberTtlSeconds(process.env));
	});

	test('the writer refuses a session without a valid epoch', () => {
		const options = sessionCookieOptionsFromEnvironment(process.env);

		for (const authVersion of [undefined, null, '1', -1, 1.5, Number.NaN, 2 ** 53]) {
			expect(() =>
				createSessionCookie(1, { authVersion } as unknown as { authVersion: number }, options),
			).toThrow('authVersion must be a non-negative safe integer.');
		}

		expect(() =>
			createSessionCookieDetails(1, undefined as unknown as { authVersion: number }, options),
		).toThrow('authVersion must be a non-negative safe integer.');
	});

	test('rejects every cookie that is not a current, signed session', () => {
		const options = sessionCookieOptionsFromEnvironment(process.env);

		const signed = (payload: string) =>
			`${payload}.${createHmac('sha256', purposeKey(options.secret, 'session'))
				.update(payload)
				.digest('hex')}`;

		const read = (cookie: string | null) =>
			readSession(
				new Request('http://example.test/', {
					headers: cookie === null ? {} : { cookie },
				}),
				options,
			);

		const cookie = (value: string) => `strata_session=${encodeURIComponent(value)}`;

		const now = Date.now();

		const ttl = SESSION_TTL_SECONDS;

		const valid = signed(`v2.42.${now}.${ttl}.3`);

		expect(read(cookie(valid))).toEqual({ userId: 42, issuedAt: now, authVersion: 3 });

		const [, , , , , signature = ''] = valid.split('.');

		const expiredAt = now - ttl * 1000 - 1_000;

		for (const [name, value] of [
			['no cookie', null],
			['another cookie name', `strata_other=${encodeURIComponent(valid)}`],
			['an empty value', cookie('')],
			// The unversioned formats, even correctly signed for this purpose, are not sessions.
			['the unversioned userId.issuedAt format', cookie(signed(`42.${now}`))],
			['the unversioned remember-me format', cookie(signed(`42.${now}.${ttl}`))],
			['another format tag', cookie(signed(`v1.42.${now}.${ttl}.3`))],
			['a cookie without a signature', cookie(`v2.42.${now}.${ttl}.3`)],
			['an empty signature', cookie(`v2.42.${now}.${ttl}.3.`)],
			['an extra field', cookie(`${valid}.extra`)],
			['a non-numeric user', cookie(signed(`v2.abc.${now}.${ttl}.3`))],
			['a non-canonical user', cookie(signed(`v2.042.${now}.${ttl}.3`))],
			['the user zero', cookie(signed(`v2.0.${now}.${ttl}.3`))],
			['an unsafe user', cookie(signed(`v2.9007199254740993.${now}.${ttl}.3`))],
			['a non-canonical issue time', cookie(signed(`v2.42.0${now}.${ttl}.3`))],
			['a non-numeric ttl', cookie(signed(`v2.42.${now}.abc.3`))],
			['a zero ttl', cookie(signed(`v2.42.${now}.0.3`))],
			['a non-canonical epoch', cookie(signed(`v2.42.${now}.${ttl}.03`))],
			['a negative epoch', cookie(signed(`v2.42.${now}.${ttl}.-3`))],
			['an expired session', cookie(signed(`v2.42.${expiredAt}.${ttl}.3`))],
			['a short signature', cookie(`v2.42.${now}.${ttl}.3.ab`)],
			[
				'a tampered signature',
				cookie(
					`v2.42.${now}.${ttl}.3.${signature.slice(0, -1)}${signature.endsWith('a') ? 'b' : 'a'}`,
				),
			],
			['a signature for another payload', cookie(`v2.42.${now}.${ttl}.4.${signature}`)],
		] as const) {
			expect({ name, session: read(value) }).toEqual({ name, session: null });
		}
	});

	test('adds secure cookie flags in production', () => {
		process.env.APP_ENV = 'production';
		process.env.SESSION_SECRET = 'explicit-production-test-session-secret';

		expect(
			createSessionCookie(1, { authVersion: 0 }, sessionCookieOptionsFromEnvironment(process.env)),
		).toContain('; Secure');
		expect(clearSessionCookie(sessionCookieOptionsFromEnvironment(process.env))).toContain(
			'; Secure',
		);
	});

	test('falls back through session secret environment variables', () => {
		delete process.env.SESSION_SECRET;
		process.env.OAUTH_STATE_SECRET = 'oauth-secret';

		const cookie = createSessionCookie(
			7,
			{ authVersion: 0 },
			sessionCookieOptionsFromEnvironment(process.env),
		);

		expect(
			readSessionUserId(
				new Request('http://example.test/', { headers: { cookie } }),
				sessionCookieOptionsFromEnvironment(process.env),
			),
		).toBe(7);

		delete process.env.OAUTH_STATE_SECRET;
		process.env.ADMIN_API_TOKEN = 'admin-secret';

		const fallbackCookie = createSessionCookie(
			8,
			{ authVersion: 0 },
			sessionCookieOptionsFromEnvironment(process.env),
		);

		expect(
			readSessionUserId(
				new Request('http://example.test/', { headers: { cookie: fallbackCookie } }),
				sessionCookieOptionsFromEnvironment(process.env),
			),
		).toBe(8);
	});

	test('reads cookie values that contain equals signs and rejects equal-length bad signatures', () => {
		const cookiePair =
			createSessionCookie(
				42,
				{ authVersion: 0 },
				sessionCookieOptionsFromEnvironment(process.env),
			).split(';')[0] ?? '';

		const encoded = cookiePair.split('=')[1] ?? '';

		const request = new Request('http://example.test/', {
			headers: { cookie: `${sessionCookieName(process.env)}=${encoded}` },
		});

		expect(readSessionUserId(request, sessionCookieOptionsFromEnvironment(process.env))).toBe(42);

		const decoded = decodeURIComponent(encoded);

		const payload = decoded.slice(0, decoded.lastIndexOf('.'));

		const signature = decoded.slice(decoded.lastIndexOf('.') + 1);

		const badSignature = `${signature.slice(0, -1)}${signature.slice(-1) === 'a' ? 'b' : 'a'}`;

		expect(
			readSessionUserId(
				new Request('http://example.test/', {
					headers: {
						cookie: `${sessionCookieName(process.env)}=${encodeURIComponent(`${payload}.${badSignature}`)}`,
					},
				}),
				sessionCookieOptionsFromEnvironment(process.env),
			),
		).toBeNull();
	});

	test('defaults to the Strata session cookie name when APP_KEY_PREFIX is pinned', () => {
		delete process.env.SESSION_COOKIE_NAME;

		expect(SESSION_COOKIE).toBe(appCookieName('session'));
		expect(sessionCookieName(process.env)).toBe(appCookieName('session'));
		expect(
			createSessionCookie(1, { authVersion: 0 }, sessionCookieOptionsFromEnvironment(process.env)),
		).toContain(`${appCookieName('session')}=`);
		expect(clearSessionCookie(sessionCookieOptionsFromEnvironment(process.env))).toContain(
			`${appCookieName('session')}=`,
		);
	});

	test('derives the session cookie name from APP_KEY_PREFIX', () => {
		const previousPrefix = process.env.APP_KEY_PREFIX;

		delete process.env.SESSION_COOKIE_NAME;
		process.env.APP_KEY_PREFIX = 'forum';

		try {
			expect(sessionCookieName(process.env)).toBe('forum_session');
			expect(
				createSessionCookie(
					11,
					{ authVersion: 0 },
					sessionCookieOptionsFromEnvironment(process.env),
				),
			).toContain('forum_session=');
		} finally {
			if (previousPrefix === undefined) {
				delete process.env.APP_KEY_PREFIX;
			} else {
				process.env.APP_KEY_PREFIX = previousPrefix;
			}
		}
	});

	test('overrides the HMAC session cookie name from SESSION_COOKIE_NAME', () => {
		process.env.SESSION_COOKIE_NAME = 'hiring_session';

		expect(sessionCookieName(process.env)).toBe('hiring_session');

		const cookie = createSessionCookie(
			11,
			{ authVersion: 0 },
			sessionCookieOptionsFromEnvironment(process.env),
		);

		expect(cookie).toContain('hiring_session=');
		expect(cookie).not.toContain(`${appCookieName('session')}=`);

		expect(
			readSessionUserId(
				new Request('http://example.test/', {
					headers: { cookie: cookie.split(';')[0] ?? '' },
				}),
				sessionCookieOptionsFromEnvironment(process.env),
			),
		).toBe(11);

		expect(
			readSessionUserId(
				new Request('http://example.test/', {
					headers: { cookie: `${appCookieName('session')}=11.1.deadbeef` },
				}),
				sessionCookieOptionsFromEnvironment(process.env),
			),
		).toBeNull();

		process.env.SESSION_COOKIE_NAME = '   ';
		expect(sessionCookieName(process.env)).toBe(appCookieName('session'));
	});

	test('creates a longer remember-me cookie that stays valid past the session TTL', () => {
		const cookie = createSessionCookie(
			42,
			{ remember: true, authVersion: 0 },
			sessionCookieOptionsFromEnvironment(process.env),
		);

		expect(cookie).toContain(`Max-Age=${SESSION_REMEMBER_TTL_SECONDS}`);

		const pair = cookie.split(';')[0] ?? '';

		const request = new Request('http://example.test/', { headers: { cookie: pair } });

		expect(readSessionUserId(request, sessionCookieOptionsFromEnvironment(process.env))).toBe(42);

		const encoded = pair.split('=')[1] ?? '';

		const decoded = decodeURIComponent(encoded);

		const parts = decoded.split('.');

		expect(parts).toHaveLength(6);
		expect(parts[3]).toBe(String(SESSION_REMEMBER_TTL_SECONDS));
	});

	test('overrides session and remember TTLs from the environment', () => {
		process.env.SESSION_TTL_SECONDS = '120';
		process.env.SESSION_REMEMBER_TTL_SECONDS = '3600';

		expect(sessionTtlSeconds(process.env)).toBe(120);
		expect(sessionRememberTtlSeconds(process.env)).toBe(3600);
		expect(
			createSessionCookie(3, { authVersion: 0 }, sessionCookieOptionsFromEnvironment(process.env)),
		).toContain('Max-Age=120');
		expect(
			createSessionCookie(
				3,
				{ remember: true, authVersion: 0 },
				sessionCookieOptionsFromEnvironment(process.env),
			),
		).toContain('Max-Age=3600');

		process.env.SESSION_TTL_SECONDS = '0';
		process.env.SESSION_REMEMBER_TTL_SECONDS = 'nope';
		expect(() => sessionTtlSeconds(process.env)).toThrow('SESSION_TTL_SECONDS');
		expect(() => sessionRememberTtlSeconds(process.env)).toThrow('SESSION_REMEMBER_TTL_SECONDS');
	});
});

test('session reader rejects invalid configuration and preserves the captured one before decoding', () => {
	const secret = 'explicit-reader-fixture-secret';

	for (const invalid of [
		{ cookieName: '', secret },
		{ cookieName: 'captured_session', secret: '' },
	]) {
		expect(() => createSessionReader(invalid)).toThrow('Invalid session reader configuration');
	}

	const configuration = { cookieName: 'captured_session', secret };

	const reader = createSessionReader(configuration);

	configuration.cookieName = 'changed_session';
	configuration.secret = 'changed-secret';
	const issuedAt = Date.now() - 1000;

	const payload = `v2.42.${issuedAt}.60.5`;

	const signature = createHmac('sha256', purposeKey(secret, 'session'))
		.update(payload)
		.digest('hex');

	const encoded = encodeURIComponent(`${payload}.${signature}`);

	expect(
		reader(
			new Request('http://example.test', { headers: { cookie: `captured_session=${encoded}` } }),
		),
	).toEqual({ userId: 42, issuedAt, authVersion: 5 });
	expect(
		reader(
			new Request('http://example.test', { headers: { cookie: `changed_session=${encoded}` } }),
		),
	).toBeNull();
});
