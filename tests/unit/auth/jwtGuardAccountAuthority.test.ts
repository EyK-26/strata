import { describe, expect, test } from 'bun:test';

import { signJwt } from '@getstrata/core/auth/jwt';
import { JwtGuard } from '@getstrata/core/auth/jwtGuard';
import type {
	AuthAccountLookup,
	AuthUserRecord,
} from '@getstrata/core/contracts/authUserDirectory';

import { scopeTokenAbilities } from '../../../src/core/auth/tokenAbilityScope';

const secret = 'jwt-account-authority-fixture-secret-32-chars';

const roleAbilities = (role: string): readonly string[] =>
	role === 'admin' ? ['*'] : ['projects:read'];

function bearer(token: string): Request {
	return new Request('http://localhost/account', { headers: { authorization: `Bearer ${token}` } });
}

function lookup(record: AuthUserRecord): AuthAccountLookup {
	return {
		async findByIdOrThrow() {
			return record;
		},
	};
}

describe('JwtGuard account authority', () => {
	test('a demoted admin loses the role and abilities their token still claims', async () => {
		const record: AuthUserRecord = { is_active: true, id: 7, role: 'admin', auth_version: 0 };

		const guard = new JwtGuard({ secret, directory: lookup(record), abilities: roleAbilities });

		const token = signJwt({ sub: 7, authVersion: 0, role: 'admin', abilities: ['*'] }, { secret });

		expect(await guard.resolve(bearer(token))).toMatchObject({ role: 'admin', abilities: ['*'] });

		record.role = 'member';

		expect(await guard.resolve(bearer(token))).toMatchObject({
			id: 7,
			role: 'member',
			abilities: ['projects:read'],
		});
	});

	test('the role comes from the account even without an ability resolver', async () => {
		const guard = new JwtGuard({
			secret,
			directory: lookup({ id: 3, role: 'member', is_active: true, auth_version: 0 }),
		});

		const token = signJwt({ sub: 3, authVersion: 0, role: 'admin' }, { secret });

		expect((await guard.resolve(bearer(token)))?.role).toBe('member');
	});

	test('token abilities only narrow the role, and omitted claims grant nothing new', async () => {
		const guard = new JwtGuard({
			secret,
			directory: lookup({ id: 4, role: 'member', is_active: true, auth_version: 0 }),
			abilities: roleAbilities,
		});

		const scoped = signJwt(
			{ sub: 4, authVersion: 0, abilities: ['projects:read', 'billing:write'] },
			{ secret },
		);

		expect((await guard.resolve(bearer(scoped)))?.abilities).toEqual(['projects:read']);

		const unscoped = await guard.resolve(bearer(signJwt({ sub: 4, authVersion: 0 }, { secret })));

		expect(unscoped).not.toBeNull();
		expect(unscoped).not.toHaveProperty('abilities');
	});

	test('email verification reflects the account record when it is reported', async () => {
		const record: AuthUserRecord = {
			id: 5,
			role: 'member',
			email_verified_at: null,
			is_active: true,
			auth_version: 0,
		};

		const guard = new JwtGuard({ secret, directory: lookup(record) });

		const token = signJwt(
			{ sub: 5, authVersion: 0, emailVerifiedAt: '2026-01-01T00:00:00.000Z' },
			{ secret },
		);

		expect((await guard.resolve(bearer(token)))?.emailVerifiedAt).toBeNull();
	});
});

describe('scopeTokenAbilities', () => {
	test('intersects claims with role grants and expands wildcards on either side', () => {
		expect(scopeTokenAbilities(['a', 'b'], ['b', 'c'])).toEqual(['b']);
		expect(scopeTokenAbilities(['*'], ['b', 'c'])).toEqual(['b', 'c']);
		expect(scopeTokenAbilities(['a'], ['*'])).toEqual(['a']);
		expect(scopeTokenAbilities([], ['*'])).toEqual([]);
	});
});
