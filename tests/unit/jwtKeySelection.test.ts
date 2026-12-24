import { describe, expect, spyOn, test } from 'bun:test';
import { createHmac } from 'node:crypto';

import {
	decodeJwtHeader,
	jwtOptionsFromEnvironment,
	signJwt,
	validateJwtOptions,
	verifyJwt,
} from '@getstrata/core/auth/jwt';
import { JwtGuard } from '@getstrata/core/auth/jwtGuard';

const active = 'synthetic-active-jwt-key-at-least-32-bytes';

const previous = 'synthetic-previous-jwt-key-at-least-32-bytes';

function token(
	payload: unknown,
	key = active,
	header: unknown = { alg: 'HS256', typ: 'JWT', kid: 'active' },
): string {
	const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');

	const unsigned = `${encode(header)}.${encode(payload)}`;

	return `${unsigned}.${createHmac('sha256', key).update(unsigned).digest('base64url')}`;
}

describe('JWT time and signing key selection', () => {
	test('accepts the exact future tolerance and rejects malformed or later issuance/not-before', () => {
		const now = 1_800_000_000.5;

		const clock = spyOn(Date, 'now').mockReturnValue(now * 1000);

		const options = { secret: active, keyId: 'active' };

		try {
			for (const claim of ['iat', 'nbf']) {
				for (const value of [now - 1, now, now + 60]) {
					expect(
						verifyJwt(token({ sub: 1, exp: now + 3600, [claim]: value }), options),
					).not.toBeNull();
				}

				for (const value of [now + 60.001, '123', null, {}, []]) {
					expect(verifyJwt(token({ sub: 1, exp: now + 3600, [claim]: value }), options)).toBeNull();
				}
			}

			expect(verifyJwt(token({ sub: 1, exp: now, iat: now }), options)).toBeNull();
			expect(verifyJwt(token({ sub: 1, exp: 'later' }), options)).toBeNull();

			const signed = signJwt({ sub: 1, iat: 0 }, options);

			expect(verifyJwt(signed, options)?.iat).toBe(now);
			expect(verifyJwt(signed, options)?.exp).toBe(Math.floor(now) + 3600);
		} finally {
			clock.mockRestore();
		}
	});

	test('signs with the active kid and selects exactly one configured verification key', () => {
		const options = {
			secret: active,
			keyId: 'active',
			verificationKeys: { previous },
		};

		const claims = { sub: 'synthetic', exp: Math.floor(Date.now() / 1000) + 3600 };

		const signed = signJwt(claims, options);

		expect(decodeJwtHeader(signed.split('.')[0] ?? '')?.kid).toBe('active');
		expect(verifyJwt(signed, options)?.sub).toBe('synthetic');
		expect(
			verifyJwt(token(claims, previous, { alg: 'HS256', kid: 'previous' }), options)?.sub,
		).toBe('synthetic');
		expect(verifyJwt(token(claims, previous), options)).toBeNull();
		expect(verifyJwt(token(claims, active, { alg: 'HS256', kid: 'previous' }), options)).toBeNull();

		for (const kid of [
			undefined,
			'',
			'unknown',
			'../active',
			1,
			null,
			{},
			'__proto__',
			'constructor',
		]) {
			expect(verifyJwt(token(claims, active, { alg: 'HS256', kid }), options)).toBeNull();
		}

		expect(verifyJwt(token(claims, active, { alg: 'none', kid: 'active' }), options)).toBeNull();
		expect(verifyJwt(token(claims, active, []), options)).toBeNull();

		const single = signJwt({ sub: 1 }, { secret: active });

		expect(decodeJwtHeader(single.split('.')[0] ?? '')?.kid).toBe('default');
		expect(verifyJwt(single, { secret: active })?.sub).toBe(1);
		expect(verifyJwt(signed, { secret: active })).toBeNull();
	});

	test('validates every key, rejects ambiguous configuration and snapshots the ring', () => {
		for (const secret of ['', ' ', 'short', `${' '.repeat(40)}short`]) {
			expect(() => signJwt({ sub: 1 }, { secret })).toThrow();
			expect(
				() =>
					new JwtGuard({
						secret,
						directory: {
							findByIdOrThrow: async () => ({
								id: 1,
								role: 'member',
								is_active: true,
								auth_version: 0,
							}),
						},
					}),
			).toThrow();
		}

		for (const verificationKeys of [
			null,
			[],
			'not-a-map',
			{ previous: 'short' },
			{ 'bad/id': previous },
			{ active: previous },
		]) {
			expect(() =>
				validateJwtOptions({
					secret: active,
					keyId: 'active',
					verificationKeys: verificationKeys as never,
				}),
			).toThrow();
		}

		expect(() => validateJwtOptions({ secret: active, keyId: '' })).toThrow();
		expect(() => validateJwtOptions({ secret: active, issuer: ' ' })).toThrow();
		expect(() => validateJwtOptions({ secret: active, audience: '' })).toThrow();

		const keys = { previous };

		const snapshot = validateJwtOptions({
			secret: active,
			keyId: 'active',
			verificationKeys: keys,
		});

		keys.previous = active;
		expect(snapshot.verificationKeys?.previous).toBe(previous);
		expect(Object.isFrozen(snapshot.verificationKeys)).toBe(true);
	});

	test('typed environment config selects keys and never exposes invalid key material', () => {
		const options = jwtOptionsFromEnvironment({
			JWT_SECRET: active,
			JWT_KEY_ID: 'active',
			JWT_VERIFY_KEYS: JSON.stringify({ previous }),
			JWT_ISSUER: 'https://issuer.example.test',
			JWT_AUDIENCE: 'synthetic-api',
			JWT_TTL_SECONDS: '90',
		});

		expect(verifyJwt(signJwt({ sub: 1 }, options), options)).toMatchObject({
			sub: 1,
			iss: 'https://issuer.example.test',
			aud: 'synthetic-api',
		});
		expect(options.ttlSeconds).toBe(90);

		for (const JWT_VERIFY_KEYS of ['[', 'null', '[]', '{"previous":"private-short-key"}']) {
			let failure: unknown;

			try {
				jwtOptionsFromEnvironment({ JWT_SECRET: active, JWT_VERIFY_KEYS });
			} catch (error) {
				failure = error;
			}

			expect(failure).toBeInstanceOf(TypeError);
			expect(String(failure)).not.toContain('private-short-key');
		}
	});

	test('configured issuer and audience are enforced after key selection', () => {
		const options = {
			secret: active,
			keyId: 'active',
			issuer: 'https://issuer.example.test',
			audience: 'synthetic-api',
		};

		const claims = {
			sub: 1,
			exp: Math.floor(Date.now() / 1000) + 3600,
			iss: options.issuer,
			aud: options.audience,
		};

		expect(verifyJwt(token(claims), options)?.sub).toBe(1);
		expect(verifyJwt(token({ ...claims, aud: ['other', options.audience] }), options)?.sub).toBe(1);
		for (const overrides of [
			{ iss: undefined },
			{ iss: 'https://other.example.test' },
			{ aud: undefined },
			{ aud: 'other' },
			{ aud: [options.audience, 123] },
		]) {
			expect(verifyJwt(token({ ...claims, ...overrides }), options)).toBeNull();
		}
	});

	test('guard rejects future claims before consulting account authority and accepts rotated keys', async () => {
		const now = 1_800_000_000;

		const clock = spyOn(Date, 'now').mockReturnValue(now * 1000);

		let lookups = 0;

		const keys = { previous };

		const guard = new JwtGuard({
			secret: active,
			keyId: 'active',
			verificationKeys: keys,
			directory: {
				async findByIdOrThrow(id) {
					lookups += 1;

					return { id, role: 'member', is_active: true, auth_version: 0 };
				},
			},
		});

		const request = (jwt: string) =>
			new Request('https://app.example.test', { headers: { authorization: `Bearer ${jwt}` } });

		try {
			for (const claim of ['iat', 'nbf']) {
				expect(
					await guard.resolve(
						request(token({ sub: 7, exp: now + 3600, iat: now, [claim]: now + 61 })),
					),
				).toBeNull();
			}

			expect(lookups).toBe(0);
			keys.previous = active;
			const rotated = token({ sub: 7, authVersion: 0, exp: now + 3600, iat: now }, previous, {
				alg: 'HS256',
				kid: 'previous',
			});

			expect(await guard.resolve(request(rotated))).toMatchObject({ id: 7, role: 'member' });
			expect(lookups).toBe(1);
		} finally {
			clock.mockRestore();
		}
	});
});
