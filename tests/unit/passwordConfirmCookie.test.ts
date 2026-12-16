import { afterEach, describe, expect, test } from 'bun:test';

import { type CredentialSource, runWithAuthContext } from '@getstrata/core/auth/authContext';
import {
	clearPasswordConfirmCookie,
	createPasswordConfirmCookie,
	DEFAULT_PASSWORD_CONFIRM_TTL_SECONDS,
	hasFreshPasswordConfirmation,
	PASSWORD_CONFIRM_COOKIE,
	passwordConfirmCookieName,
	passwordConfirmOptionsFromEnvironment,
	passwordConfirmTtlSeconds,
} from '@getstrata/core/auth/passwordConfirmCookie';

describe('passwordConfirmCookie', () => {
	test('mixed requests bind a confirmation only to the credential the guard selected', () => {
		const options = {
			cookieName: 'confirmed',
			production: true,
			ttlSeconds: 100,
			secret: 'fixture-confirmation-secret',
			sessionCookie: { cookieName: 'session', production: true },
		};

		const request = (authorization: string, ...cookies: string[]) =>
			new Request('https://example.test/confirm-password', {
				headers: { authorization, cookie: cookies.join('; ') },
			});

		const selected = <Result>(source: CredentialSource, work: () => Result) =>
			runWithAuthContext({ id: 42, authVersion: 3 }, source, work);

		const browser = '__Host-session=first-browser-session';

		const nextBrowser = '__Host-session=second-browser-session';

		const bearer = 'Bearer first-private-token';

		const nextBearer = 'Bearer second-private-token';

		const basic = `Basic ${btoa('user@example.test:some-password')}`;

		const otherBasic = `Basic ${btoa('user@example.test:new-password')}`;

		const make = (source: CredentialSource, input: Request) =>
			selected(
				source,
				() => createPasswordConfirmCookie(42, 3, options, input).split(';')[0] ?? '',
			);

		const fresh = (source: CredentialSource, input: Request) =>
			selected(source, () => hasFreshPasswordConfirmation(input, 42, 3, options));

		const tokenProof = make('bearer', request(bearer));

		expect(tokenProof).not.toContain('first-private-token');
		expect(fresh('bearer', request('bearer first-private-token', tokenProof))).toBe(true);
		expect(fresh('bearer', request(nextBearer, browser, tokenProof))).toBe(false);
		expect(fresh('bearer', request(bearer, nextBrowser, tokenProof))).toBe(true);
		expect(fresh('bearer', request('', browser, tokenProof))).toBe(false);
		expect(fresh('session', request(bearer, browser, tokenProof))).toBe(false);
		expect(fresh('bearer', request(bearer, '__Host-confirmed=v2.42.invalid.3.signature'))).toBe(
			false,
		);
		expect(() =>
			selected('bearer', () => createPasswordConfirmCookie(42, -1, options, request(bearer))),
		).toThrow('Invalid authentication version');

		const sessionProof = make('session', request(bearer, browser));

		expect(fresh('session', request(nextBearer, browser, sessionProof))).toBe(true);
		expect(fresh('session', request(bearer, nextBrowser, sessionProof))).toBe(false);
		expect(fresh('bearer', request(bearer, browser, sessionProof))).toBe(false);
		expect(fresh('guest', request(bearer, browser, sessionProof))).toBe(false);

		const basicProof = make('basic', request(basic, browser));

		expect(fresh('basic', request(basic, basicProof))).toBe(true);
		expect(fresh('basic', request(otherBasic, browser, basicProof))).toBe(false);
		expect(fresh('basic', request('', browser, basicProof))).toBe(false);
		expect(fresh('bearer', request(bearer, browser, basicProof))).toBe(false);
	});

	for (const production of [false, true]) {
		test(`proofs are scoped to one browser session (production=${production})`, () => {
			const name = production ? '__Host-session' : 'session';

			const options = {
				cookieName: 'confirmed',
				production,
				ttlSeconds: 100,
				secret: 'fixture-confirmation-secret',
				sessionCookie: { cookieName: 'session', production },
			};

			const request = (...cookies: string[]) =>
				new Request('https://example.test/confirm-password', {
					headers: { cookie: cookies.join('; ') },
				});

			const original = `${name}=first-session`;

			const confirmation =
				createPasswordConfirmCookie(42, 3, options, request(original)).split(';')[0] ?? '';

			expect(hasFreshPasswordConfirmation(request(original, confirmation), 42, 3, options)).toBe(
				true,
			);
			expect(
				hasFreshPasswordConfirmation(request(`${name}=new-session`, confirmation), 42, 3, options),
			).toBe(false);
			expect(hasFreshPasswordConfirmation(request(confirmation), 42, 3, options)).toBe(false);
			expect(() => createPasswordConfirmCookie(42, 3, options)).toThrow(
				'requires a browser session',
			);
		});
	}

	const originalAppEnv = process.env.APP_ENV;

	const originalSessionSecret = process.env.SESSION_SECRET;

	const originalOAuthStateSecret = process.env.OAUTH_STATE_SECRET;

	const originalCookieName = process.env.PASSWORD_CONFIRM_COOKIE_NAME;

	const originalTimeout = process.env.PASSWORD_CONFIRM_TIMEOUT;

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

		if (originalCookieName === undefined) {
			delete process.env.PASSWORD_CONFIRM_COOKIE_NAME;
		} else {
			process.env.PASSWORD_CONFIRM_COOKIE_NAME = originalCookieName;
		}

		if (originalTimeout === undefined) {
			delete process.env.PASSWORD_CONFIRM_TIMEOUT;
		} else {
			process.env.PASSWORD_CONFIRM_TIMEOUT = originalTimeout;
		}
	});

	test('creates and reads a signed confirmation cookie', () => {
		const cookiePair =
			createPasswordConfirmCookie(
				42,
				undefined,
				passwordConfirmOptionsFromEnvironment(process.env),
			).split(';')[0] ?? '';

		const request = new Request('http://example.test/account/export', {
			headers: { cookie: cookiePair },
		});

		expect(
			hasFreshPasswordConfirmation(
				request,
				42,
				undefined,
				passwordConfirmOptionsFromEnvironment(process.env),
			),
		).toBe(true);
		expect(
			hasFreshPasswordConfirmation(
				request,
				7,
				undefined,
				passwordConfirmOptionsFromEnvironment(process.env),
			),
		).toBe(false);
	});

	test('rejects missing, malformed, expired, and tampered cookies', () => {
		expect(
			hasFreshPasswordConfirmation(
				new Request('http://example.test/account/export'),
				42,
				undefined,
				passwordConfirmOptionsFromEnvironment(process.env),
			),
		).toBe(false);

		expect(
			hasFreshPasswordConfirmation(
				new Request('http://example.test/account/export', {
					headers: { cookie: 'strata_session=1.2.deadbeef' },
				}),
				42,
				undefined,
				passwordConfirmOptionsFromEnvironment(process.env),
			),
		).toBe(false);

		expect(
			hasFreshPasswordConfirmation(
				new Request('http://example.test/account/export', {
					headers: { cookie: 'strata_password_confirmed=1.2' },
				}),
				1,
				undefined,
				passwordConfirmOptionsFromEnvironment(process.env),
			),
		).toBe(false);

		expect(
			hasFreshPasswordConfirmation(
				new Request('http://example.test/account/export', {
					headers: { cookie: 'strata_password_confirmed=0.123.deadbeef' },
				}),
				1,
				undefined,
				passwordConfirmOptionsFromEnvironment(process.env),
			),
		).toBe(false);

		expect(
			hasFreshPasswordConfirmation(
				new Request('http://example.test/account/export', {
					headers: { cookie: 'strata_password_confirmed=1.abc.deadbeef' },
				}),
				1,
				undefined,
				passwordConfirmOptionsFromEnvironment(process.env),
			),
		).toBe(false);

		const expiredConfirmedAt = Date.now() - DEFAULT_PASSWORD_CONFIRM_TTL_SECONDS * 1000 - 1_000;

		expect(
			hasFreshPasswordConfirmation(
				new Request('http://example.test/account/export', {
					headers: {
						cookie: `strata_password_confirmed=${encodeURIComponent(`${42}.${expiredConfirmedAt}.deadbeef`)}`,
					},
				}),
				42,
				undefined,
				passwordConfirmOptionsFromEnvironment(process.env),
			),
		).toBe(false);

		const freshConfirmedAt = Date.now();

		expect(
			hasFreshPasswordConfirmation(
				new Request('http://example.test/account/export', {
					headers: { cookie: `strata_password_confirmed=1.${freshConfirmedAt}.` },
				}),
				1,
				undefined,
				passwordConfirmOptionsFromEnvironment(process.env),
			),
		).toBe(false);

		const validCookie =
			createPasswordConfirmCookie(42, undefined, passwordConfirmOptionsFromEnvironment(process.env))
				.split(';')[0]
				?.split('=')[1] ?? '';

		const decoded = decodeURIComponent(validCookie);

		const [userIdRaw, confirmedAtRaw, signature] = decoded.split('.');

		const shortSignature = 'ab';

		expect(
			hasFreshPasswordConfirmation(
				new Request('http://example.test/account/export', {
					headers: {
						cookie: `strata_password_confirmed=${encodeURIComponent(`${userIdRaw}.${confirmedAtRaw}.${shortSignature}`)}`,
					},
				}),
				42,
				undefined,
				passwordConfirmOptionsFromEnvironment(process.env),
			),
		).toBe(false);

		const badSignature = `${signature?.slice(0, -1)}${signature?.slice(-1) === 'a' ? 'b' : 'a'}`;

		expect(
			hasFreshPasswordConfirmation(
				new Request('http://example.test/account/export', {
					headers: {
						cookie: `strata_password_confirmed=${encodeURIComponent(`${userIdRaw}.${confirmedAtRaw}.${badSignature}`)}`,
					},
				}),
				42,
				undefined,
				passwordConfirmOptionsFromEnvironment(process.env),
			),
		).toBe(false);
	});

	test('adds secure cookie flags in production', () => {
		process.env.APP_ENV = 'production';
		process.env.SESSION_SECRET = 'explicit-production-test-session-secret';

		expect(
			createPasswordConfirmCookie(1, undefined, passwordConfirmOptionsFromEnvironment(process.env)),
		).toContain('; Secure');
		expect(
			clearPasswordConfirmCookie(passwordConfirmOptionsFromEnvironment(process.env)),
		).toContain('; Secure');
	});

	test('falls back through session secret environment variables', () => {
		delete process.env.SESSION_SECRET;
		process.env.OAUTH_STATE_SECRET = 'oauth-secret';

		const cookie = createPasswordConfirmCookie(
			7,
			undefined,
			passwordConfirmOptionsFromEnvironment(process.env),
		);

		expect(
			hasFreshPasswordConfirmation(
				new Request('http://example.test/', { headers: { cookie } }),
				7,
				undefined,
				passwordConfirmOptionsFromEnvironment(process.env),
			),
		).toBe(true);

		delete process.env.OAUTH_STATE_SECRET;
		const fallbackCookie = createPasswordConfirmCookie(
			8,
			undefined,
			passwordConfirmOptionsFromEnvironment(process.env),
		);

		expect(
			hasFreshPasswordConfirmation(
				new Request('http://example.test/', { headers: { cookie: fallbackCookie } }),
				8,
				undefined,
				passwordConfirmOptionsFromEnvironment(process.env),
			),
		).toBe(true);
	});

	test('defaults to the Strata confirmation cookie name', () => {
		delete process.env.PASSWORD_CONFIRM_COOKIE_NAME;

		expect(PASSWORD_CONFIRM_COOKIE).toBe('strata_password_confirmed');
		expect(passwordConfirmCookieName(process.env)).toBe('strata_password_confirmed');
		expect(
			createPasswordConfirmCookie(1, undefined, passwordConfirmOptionsFromEnvironment(process.env)),
		).toContain('strata_password_confirmed=');
		expect(
			clearPasswordConfirmCookie(passwordConfirmOptionsFromEnvironment(process.env)),
		).toContain('strata_password_confirmed=');
	});

	test('overrides the confirmation cookie name and TTL', () => {
		process.env.PASSWORD_CONFIRM_COOKIE_NAME = 'acme_confirmed';
		process.env.PASSWORD_CONFIRM_TIMEOUT = '90';

		expect(passwordConfirmCookieName(process.env)).toBe('acme_confirmed');
		expect(passwordConfirmTtlSeconds(process.env)).toBe(90);

		const cookie = createPasswordConfirmCookie(
			11,
			undefined,
			passwordConfirmOptionsFromEnvironment(process.env),
		);

		expect(cookie).toContain('acme_confirmed=');
		expect(cookie).toContain('Max-Age=90');
		expect(cookie).not.toContain('strata_password_confirmed=');

		expect(
			hasFreshPasswordConfirmation(
				new Request('http://example.test/', {
					headers: { cookie: cookie.split(';')[0] ?? '' },
				}),
				11,
				undefined,
				passwordConfirmOptionsFromEnvironment(process.env),
			),
		).toBe(true);

		process.env.PASSWORD_CONFIRM_COOKIE_NAME = '   ';
		process.env.PASSWORD_CONFIRM_TIMEOUT = 'nope';
		expect(passwordConfirmCookieName(process.env)).toBe('strata_password_confirmed');
		expect(() => passwordConfirmTtlSeconds(process.env)).toThrow();

		process.env.PASSWORD_CONFIRM_TIMEOUT = '0';
		expect(() => passwordConfirmTtlSeconds(process.env)).toThrow();
	});
});
