import { describe, expect, test } from 'bun:test';
import { createHmac } from 'node:crypto';

import {
	jwtOptionsFromEnvironment,
	jwtTtlSeconds,
	signJwt,
	verifyJwt,
} from '@getstrata/core/auth/jwt';

const secret = 'unit-jwt-secret-with-at-least-32-bytes';

function signedToken(payload: unknown, alg = 'HS256'): string {
	const header = Buffer.from(JSON.stringify({ alg, typ: 'JWT', kid: 'default' })).toString(
		'base64url',
	);

	const data = Buffer.from(JSON.stringify(payload)).toString('base64url');

	const signature = createHmac('sha256', secret).update(`${header}.${data}`).digest('base64url');

	return `${header}.${data}.${signature}`;
}

describe('jwt helpers', () => {
	test('honors ttl override and JWT_TTL_SECONDS', () => {
		expect(
			jwtOptionsFromEnvironment({ JWT_SECRET: secret, JWT_TTL_SECONDS: '120' }).ttlSeconds,
		).toBe(120);
		expect(jwtTtlSeconds(90)).toBe(90);
		expect(jwtTtlSeconds()).toBe(3600);
		expect(() =>
			jwtOptionsFromEnvironment({ JWT_SECRET: secret, JWT_TTL_SECONDS: 'nope' }),
		).toThrow();
		expect(() => jwtTtlSeconds(1.5)).toThrow();
		expect(() => jwtTtlSeconds(0)).toThrow();
	});

	test('verifyJwt rejects a signed subject that is not a string or number', () => {
		const exp = Math.floor(Date.now() / 1000) + 60;

		for (const sub of [true, { id: 1 }, [1], null]) {
			expect(verifyJwt(signedToken({ sub, exp }), { secret })).toBeNull();
		}

		expect(verifyJwt(signedToken('not-claims'), { secret })).toBeNull();
		expect(verifyJwt(signedToken({ sub: 'user-1', exp }), { secret })).toMatchObject({
			sub: 'user-1',
		});
	});

	test('verifyJwt rejects wrong algorithm, missing subject, expiry, and garbage', () => {
		const exp = Math.floor(Date.now() / 1000) + 60;

		for (const token of [
			signedToken({ sub: 1, exp }, 'none'),
			signedToken({ role: 'admin', exp }),
			signedToken({ sub: 1 }),
			signedToken({ sub: 1, exp: 1 }),
			'a.b',
			'a.b.c',
			'.b.c',
			'a..c',
			signedToken({ sub: null, exp }),
		]) {
			expect(verifyJwt(token, { secret })).toBeNull();
		}

		const header = Buffer.from(JSON.stringify({ alg: 'HS256', kid: 'default' })).toString(
			'base64url',
		);

		const malformedData = `${header}.@@@`;

		const badHeader = `${Buffer.from('not-json').toString('base64url')}.${Buffer.from(
			JSON.stringify({ sub: 1, exp }),
		).toString('base64url')}`;

		for (const unsigned of [malformedData, badHeader]) {
			const signature = createHmac('sha256', secret).update(unsigned).digest('base64url');

			expect(verifyJwt(`${unsigned}.${signature}`, { secret })).toBeNull();
		}

		expect(verifyJwt(signJwt({ sub: 'candidate-2' }, { secret }), { secret })?.sub).toBe(
			'candidate-2',
		);
	});

	test('JWT configuration never falls back to the session secret and isolates development keys', () => {
		const sessionSecret = 'session-secret-for-jwt-fallback-tests';

		const env = { NODE_ENV: 'test', APP_KEY_PREFIX: 'jwt-helper-test' };

		const configured = jwtOptionsFromEnvironment({ ...env, SESSION_SECRET: sessionSecret });

		const token = signJwt({ sub: 7 }, configured);

		expect(verifyJwt(token, { secret: sessionSecret })).toBeNull();
		expect(verifyJwt(token, jwtOptionsFromEnvironment(env))?.sub).toBe(7);
		expect(
			verifyJwt(token, jwtOptionsFromEnvironment({ ...env, APP_KEY_PREFIX: 'jwt-helper-other' })),
		).toBeNull();

		for (const production of [
			{ NODE_ENV: 'production' },
			{ NODE_ENV: 'test', APP_ENV: 'staging' },
		]) {
			expect(() => jwtOptionsFromEnvironment(production)).toThrow(
				/JWT_SECRET must be set outside development/,
			);
		}
	});
});

test('verifyJwt rejects a bare secret string as invalid input', () => {
	const secret = 'synthetic-bare-secret-of-32-bytes-or-more';

	const token = signJwt({ sub: 1 }, { secret });

	expect(() => verifyJwt(token, secret as never)).toThrow('Explicit JWT secret is required.');
});
