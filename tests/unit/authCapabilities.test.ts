import { describe, expect, test } from 'bun:test';

import {
	createMetadataAuthManager,
	type MetadataAuthOptions,
} from '#bootstrap/auth/metadataAuthManager';
import { hashPassword } from '#core/auth/password';
import type { AuthUserDirectory } from '#core/contracts/authUserDirectory';
import { createMfaSecretCodec } from '#core/crypto/mfaSecret';

import { authDirectory, noAccountWrites } from '../helpers/authDirectory';
import { authFixtureOutcome } from '../helpers/authOutcome';
import { stubSessionGuard } from '../helpers/stubSessionGuard';

const member = { id: 41, role: 'member', is_active: true, auth_version: 0 };

function manager(directory: AuthUserDirectory, selected: Partial<MetadataAuthOptions>) {
	return createMetadataAuthManager(
		directory,
		{
			apiTokens: false,
			basic: false,
			mfaSecrets: createMfaSecretCodec({ APP_ENV: 'test' }, { required: false }),
			production: true,
			allowDevHeaders: false,
			abilities: { admin: ['*'], member: [] },
			roleAbilities: (role) => (role === 'member' ? ['profile:read'] : []),
			...selected,
		},
		noAccountWrites,
	);
}

const request = (authorization?: string) =>
	new Request('http://example.test/', { headers: authorization ? { authorization } : {} });

const basic = (email: string, password: string) => `Basic ${btoa(`${email}:${password}`)}`;

describe('selected authentication mechanisms', () => {
	test('without a mechanism every credential is refused and nobody is signed in', async () => {
		const auth = manager(authDirectory(), {});

		expect((await auth.authenticate(request())).status).toBe('absent');
		for (const authorization of ['Bearer opaque', basic('a@example.test', 'password')]) {
			expect((await auth.authenticate(request(authorization))).status).toBe('invalid');
		}
	});

	test('a session guard signs in alone', async () => {
		const auth = manager(authDirectory(), {
			sessionGuard: {
				authenticate: () => authFixtureOutcome({ isActive: true, authVersion: 0, id: 11 }),
			},
		});

		expect(await auth.resolve(request())).toEqual({
			isActive: true,
			authVersion: 0,
			id: 11,
			abilities: [],
		});
	});

	test('a bearer resolver keeps its private receiver and needs no account lookup', async () => {
		class Tokens implements AuthUserDirectory {
			#token = 'opaque-fixture';
			findByEmail = authDirectory().findByEmail;
			findByIdOrThrow = authDirectory().findByIdOrThrow;
			async resolveUserFromToken(token: string) {
				return token === this.#token ? { id: 12, isActive: true, authVersion: 0 } : null;
			}
		}

		const auth = manager(new Tokens(), { apiTokens: true });

		expect(await auth.resolveWithSource(request('Bearer opaque-fixture'))).toEqual({
			user: { authVersion: 0, id: 12, isActive: true, abilities: [] },
			credentialSource: 'bearer',
		});
	});

	test('each scheme reaches its own guard, and one request verifies Basic once', async () => {
		const password = await hashPassword('correct');

		let lookups = 0;

		let sessions = 0;

		const auth = manager(
			authDirectory({
				findByEmail: async (email) => {
					lookups++;

					return email === 'member@example.test' ? { ...member, password } : null;
				},
				resolveUserFromToken: async (token) =>
					token === 'opaque' ? { isActive: true, authVersion: 0, id: 2 } : null,
			}),
			{
				apiTokens: true,
				basic: true,
				sessionGuard: stubSessionGuard(() => {
					sessions++;

					return { id: 1, role: 'member', authVersion: 0, isActive: true };
				}),
			},
		);

		expect((await auth.resolve(request('Bearer opaque')))?.id).toBe(2);
		const proof = request(basic('member@example.test', 'correct'));

		expect(await auth.resolveWithSource(proof)).toEqual({
			user: {
				isActive: true,
				authVersion: 0,
				id: 41,
				role: 'member',
				emailVerifiedAt: null,
				abilities: ['profile:read'],
			},
			credentialSource: 'basic',
		});
		expect((await auth.requireUser(proof)).id).toBe(41);
		expect(lookups).toBe(1);

		// A refused credential never falls through to the session.
		for (const authorization of ['Bearer invalid', basic('member@example.test', 'wrong')]) {
			expect((await auth.authenticate(request(authorization))).status).toBe('invalid');
		}

		expect(sessions).toBe(0);
		expect((await auth.resolve(request()))?.id).toBe(1);
		expect(sessions).toBe(1);
	});

	test('an account whose role is not a string is not admitted', async () => {
		const auth = manager(
			authDirectory({
				findByEmail: async () => ({
					...member,
					...JSON.parse('{"role":true}'),
					password: await hashPassword('correct'),
				}),
			}),
			{ basic: true },
		);

		expect(await auth.authenticate(request(basic('member@example.test', 'correct')))).toMatchObject(
			{
				status: 'error',
				user: null,
				credentialSource: 'basic',
				error: new TypeError('Invalid principal role.'),
			},
		);
	});
});
