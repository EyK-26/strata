import { afterEach, describe, expect, setSystemTime, test } from 'bun:test';
import { createHmac } from 'node:crypto';

import { type CredentialSource, runWithAuthContext } from '@getstrata/core/auth/authContext';
import {
	clearPasswordConfirmCookie,
	createPasswordConfirmCookie,
	createPasswordConfirmToken,
	DEFAULT_PASSWORD_CONFIRM_TTL_SECONDS,
	hasFreshPasswordConfirmation,
	PASSWORD_CONFIRM_COOKIE,
	passwordConfirmCookieName,
	passwordConfirmOptionsFromEnvironment,
	passwordConfirmTtlSeconds,
} from '@getstrata/core/auth/passwordConfirmCookie';

import { purposeKey } from '../../src/core/security/purposeKey';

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
			runWithAuthContext({ isActive: true, id: 42, authVersion: 3 }, source, work);

		const browser = '__Host-session=first-browser-session';

		const nextBrowser = '__Host-session=second-browser-session';

		const bearer = 'Bearer first-private-token';

		const nextBearer = 'Bearer second-private-token';

		const basic = `Basic ${btoa('user@example.test:some-password')}`;

		const make = (source: CredentialSource, input: Request) =>
			selected(
				source,
				() => createPasswordConfirmCookie(42, 3, options, input).split(';')[0] ?? '',
			);

		const fresh = (source: CredentialSource, input: Request) =>
			selected(source, () => hasFreshPasswordConfirmation(input, 42, 3, options));

		const sessionProof = make('session', request(bearer, browser));

		expect(fresh('session', request(nextBearer, browser, sessionProof))).toBe(true);
		expect(fresh('session', request(bearer, nextBrowser, sessionProof))).toBe(false);
		expect(fresh('guest', request(bearer, browser, sessionProof))).toBe(false);
		// Token and Basic clients never confirm by cookie.
		expect(fresh('bearer', request(bearer, browser, sessionProof))).toBe(false);
		expect(fresh('basic', request(basic, browser, sessionProof))).toBe(false);
		expect(() =>
			selected('session', () => createPasswordConfirmCookie(42, -1, options, request('', browser))),
		).toThrow('Invalid authentication version');
	});

	test('token and Basic proofs travel in a header, bound to the credential', () => {
		const options = {
			cookieName: 'confirmed',
			production: true,
			ttlSeconds: 100,
			secret: 'fixture-confirmation-secret',
			apiTokenScheme: 'Token',
		};

		const request = (authorization: string, proof?: string, header = 'X-Password-Confirmation') =>
			new Request('https://example.test/confirm-password', {
				headers: { authorization, ...(proof === undefined ? {} : { [header]: proof }) },
			});

		const as = <Result>(
			source: CredentialSource,
			tokenId: number | undefined,
			work: () => Result,
		) =>
			runWithAuthContext(
				{ isActive: true, id: 42, authVersion: 3, ...(tokenId ? { tokenId } : {}) },
				source,
				work,
			);

		const issue = (source: CredentialSource, tokenId: number | undefined, authorization: string) =>
			as(source, tokenId, () => createPasswordConfirmToken(42, 3, options, request(authorization)));

		const fresh = (
			source: CredentialSource,
			tokenId: number | undefined,
			input: Request,
			version = 3,
		) => as(source, tokenId, () => hasFreshPasswordConfirmation(input, 42, version, options));

		const basic = `Basic ${btoa('user@example.test:some-password')}`;

		for (const [source, tokenId, authorization, other, otherTokenId] of [
			['bearer', 7, 'Bearer first', 'Bearer second', 8],
			['bearer', undefined, 'Bearer a.b.c', 'Bearer d.e.f', undefined],
			['bearer', undefined, 'Token custom', 'Token changed', undefined],
			['basic', undefined, basic, `Basic ${btoa('user@example.test:new')}`, undefined],
		] as const) {
			const { confirmation, expiresAt } = issue(source, tokenId, authorization);

			expect(confirmation).not.toContain(authorization.split(' ')[1] ?? '');
			expect(expiresAt.getTime()).toBeGreaterThan(Date.now() + 99_000);
			expect(fresh(source, tokenId, request(authorization, confirmation))).toBe(true);
			expect(fresh(source, otherTokenId, request(other, confirmation))).toBe(false);
			expect(fresh(source, tokenId, request(authorization))).toBe(false);
			expect(fresh(source, tokenId, request(authorization, confirmation, 'X-Confirmation'))).toBe(
				false,
			);
			expect(fresh(source, tokenId, request(authorization, confirmation), 4)).toBe(false);
			// The same value as a cookie confirms nothing.
			expect(
				fresh(
					source,
					tokenId,
					new Request('https://example.test/', {
						headers: { authorization, cookie: `__Host-confirmed=${confirmation}` },
					}),
				),
			).toBe(false);

			try {
				setSystemTime(new Date(expiresAt.getTime() + 1));
				expect(fresh(source, tokenId, request(authorization, confirmation))).toBe(false);
			} finally {
				setSystemTime();
			}
		}

		// A clock that moves between two readings must not separate the reported expiry from
		// the signed time.
		const realNow = Date.now;

		let ticks = 1_800_000_000_000;

		Date.now = () => ticks++;

		try {
			const { confirmation, expiresAt } = issue('bearer', 7, 'Bearer first');

			Date.now = () => expiresAt.getTime();
			expect(fresh('bearer', 7, request('Bearer first', confirmation))).toBe(true);
			Date.now = () => expiresAt.getTime() + 1;
			expect(fresh('bearer', 7, request('Bearer first', confirmation))).toBe(false);
		} finally {
			Date.now = realNow;
		}

		for (const [source, authorization] of [
			['basic', 'Basic '],
			['bearer', ''],
		] as const) {
			expect(() => issue(source, undefined, authorization)).toThrow(
				'requires an Authorization credential',
			);
			expect(fresh(source, undefined, request(authorization, 'v2.42.1.3.signature'))).toBe(false);
		}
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

	test('creates and reads a signed confirmation cookie bound to the account epoch', () => {
		const options = passwordConfirmOptionsFromEnvironment(process.env);

		const cookiePair = createPasswordConfirmCookie(42, 3, options).split(';')[0] ?? '';

		expect(cookiePair).toMatch(/^strata_password_confirmed=v2\.42\.\d+\.3\.[0-9a-f]{64}$/);

		const request = new Request('http://example.test/account/export', {
			headers: { cookie: cookiePair },
		});

		expect(hasFreshPasswordConfirmation(request, 42, 3, options)).toBe(true);
		expect(hasFreshPasswordConfirmation(request, 7, 3, options)).toBe(false);
		// A stale epoch: the account was revoked or reactivated since the confirmation.
		expect(hasFreshPasswordConfirmation(request, 42, 4, options)).toBe(false);
		// A principal without an epoch, as JavaScript supplies it, has no confirmation.
		expect(hasFreshPasswordConfirmation(request, 42, undefined as unknown as number, options)).toBe(
			false,
		);
	});

	test('the writer refuses an account without a valid epoch', () => {
		const options = passwordConfirmOptionsFromEnvironment(process.env);

		for (const authVersion of [undefined, null, '3', -1, 0.5, Number.NaN, 2 ** 53]) {
			expect(() =>
				createPasswordConfirmCookie(42, authVersion as unknown as number, options),
			).toThrow('Invalid authentication version.');
		}
	});

	test('rejects every proof that is not a fresh, signed confirmation of this account epoch', () => {
		const options = passwordConfirmOptionsFromEnvironment(process.env);

		const signed = (payload: string) =>
			`${payload}.${createHmac('sha256', purposeKey(options.secret, 'password-confirm'))
				.update(`password-confirm:${payload}`)
				.digest('hex')}`;

		const fresh = (value: string | null, userId = 42) =>
			hasFreshPasswordConfirmation(
				new Request('http://example.test/account/export', {
					headers: value === null ? {} : { cookie: value },
				}),
				userId,
				3,
				options,
			);

		const cookie = (value: string) => `strata_password_confirmed=${encodeURIComponent(value)}`;

		const now = Date.now();

		const valid = signed(`v2.42.${now}.3`);

		expect(fresh(cookie(valid))).toBe(true);

		const expiredAt = now - DEFAULT_PASSWORD_CONFIRM_TTL_SECONDS * 1000 - 1_000;

		const [, , , , signature = ''] = valid.split('.');

		for (const [name, value] of [
			['no cookie', null],
			['a session cookie', `strata_session=${valid}`],
			['an empty proof', cookie('')],
			// The unversioned format, even correctly signed for this purpose, is not a confirmation.
			['the unversioned userId.timestamp format', cookie(signed(`42.${now}`))],
			['another format tag', cookie(signed(`v1.42.${now}.3`))],
			['a proof without a signature', cookie(`v2.42.${now}.3`)],
			['an empty signature', cookie(`v2.42.${now}.3.`)],
			['an extra field', cookie(`${valid}.extra`)],
			['a non-numeric user', cookie(signed(`v2.abc.${now}.3`))],
			['a non-canonical user', cookie(signed(`v2.042.${now}.3`))],
			['a non-canonical timestamp', cookie(signed(`v2.42.0${now}.3`))],
			['a non-numeric timestamp', cookie(signed('v2.42.abc.3'))],
			['a non-canonical epoch', cookie(signed(`v2.42.${now}.03`))],
			['a negative epoch', cookie(signed(`v2.42.${now}.-3`))],
			['an unsafe user', cookie(signed(`v2.9007199254740993.${now}.3`))],
			['an unsafe epoch', cookie(signed(`v2.42.${now}.9007199254740993`))],
			['another user', cookie(signed(`v2.7.${now}.3`))],
			['a stale epoch', cookie(signed(`v2.42.${now}.2`))],
			['an expired proof', cookie(signed(`v2.42.${expiredAt}.3`))],
			['a short signature', cookie(`v2.42.${now}.3.ab`)],
			[
				'a tampered signature',
				cookie(`v2.42.${now}.3.${signature.slice(0, -1)}${signature.endsWith('a') ? 'b' : 'a'}`),
			],
			['a signature for another payload', cookie(`v2.42.${now + 1}.3.${signature}`)],
		] as const) {
			expect({ name, fresh: fresh(value) }).toEqual({ name, fresh: false });
		}

		// The user id zero never names an account, even when it is the principal's.
		expect(fresh(cookie(signed(`v2.0.${now}.3`)), 0)).toBe(false);
		// A principal without an epoch is never confirmed.
		expect(
			hasFreshPasswordConfirmation(
				new Request('http://example.test/account/export', { headers: { cookie: cookie(valid) } }),
				42,
				undefined as unknown as number,
				options,
			),
		).toBe(false);
	});

	test('adds secure cookie flags in production', () => {
		process.env.APP_ENV = 'production';
		process.env.SESSION_SECRET = 'explicit-production-test-session-secret';

		expect(
			createPasswordConfirmCookie(1, 0, passwordConfirmOptionsFromEnvironment(process.env)),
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
			0,
			passwordConfirmOptionsFromEnvironment(process.env),
		);

		expect(
			hasFreshPasswordConfirmation(
				new Request('http://example.test/', { headers: { cookie } }),
				7,
				0,
				passwordConfirmOptionsFromEnvironment(process.env),
			),
		).toBe(true);

		delete process.env.OAUTH_STATE_SECRET;
		const fallbackCookie = createPasswordConfirmCookie(
			8,
			0,
			passwordConfirmOptionsFromEnvironment(process.env),
		);

		expect(
			hasFreshPasswordConfirmation(
				new Request('http://example.test/', { headers: { cookie: fallbackCookie } }),
				8,
				0,
				passwordConfirmOptionsFromEnvironment(process.env),
			),
		).toBe(true);
	});

	test('defaults to the Strata confirmation cookie name', () => {
		delete process.env.PASSWORD_CONFIRM_COOKIE_NAME;

		expect(PASSWORD_CONFIRM_COOKIE).toBe('strata_password_confirmed');
		expect(passwordConfirmCookieName(process.env)).toBe('strata_password_confirmed');
		expect(
			createPasswordConfirmCookie(1, 0, passwordConfirmOptionsFromEnvironment(process.env)),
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
			0,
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
				0,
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
