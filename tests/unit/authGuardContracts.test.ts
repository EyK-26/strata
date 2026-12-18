import { describe, expect, test } from 'bun:test';

import {
	type AuthGuard,
	AuthManager,
	CompositeGuard,
	DatabaseTokenGuard,
	GuestGuard,
} from '@getstrata/core/auth/guard';

import { authFixtureOutcome } from '../helpers/authOutcome';

const abilities = { admin: ['*'], member: ['read'] };

describe('GuestGuard dev headers', () => {
	test('an empty dev user id header is an invalid guest credential, not an anonymous request', () => {
		const guard = new GuestGuard({ production: false, allowDevHeaders: true, abilities });

		const request = new Request('http://example.test/', {
			headers: { 'x-authenticated-user-id': '' },
		});

		expect(guard.authenticate(request)).toMatchObject({
			status: 'invalid',
			user: null,
			credentialSource: 'guest',
		});
		expect(guard.resolve(request)).toBeNull();
	});
});

describe('DatabaseTokenGuard', () => {
	test('a bare Bearer scheme without a token is invalid and never reaches the resolver', async () => {
		let lookups = 0;

		const guard = new DatabaseTokenGuard({
			resolveUserFromToken: async () => {
				lookups++;

				return { isActive: true, authVersion: 0, id: 1, abilities: [] };
			},
		});

		const request = new Request('http://example.test/', {
			headers: { authorization: 'Bearer' },
		});

		expect(await guard.authenticate(request)).toMatchObject({
			status: 'invalid',
			user: null,
			credentialSource: 'bearer',
		});
		expect(await guard.resolve(request)).toBeNull();
		expect(lookups).toBe(0);
	});
});

describe('CompositeGuard.resolve', () => {
	test('returns the first non-absent guard user', async () => {
		const user = { id: 9, abilities: ['read'], isActive: true, authVersion: 0 };

		const composite = new CompositeGuard([
			{ authenticate: () => authFixtureOutcome(null) },
			{ authenticate: () => authFixtureOutcome(user, 'bearer') },
		]);

		expect(await composite.resolve(new Request('http://example.test/'))).toEqual(user);
	});

	test('returns null when every guard is absent', async () => {
		const composite = new CompositeGuard([{ authenticate: () => authFixtureOutcome(null) }]);

		expect(await composite.resolve(new Request('http://example.test/'))).toBeNull();
	});
});

describe('AuthManager guard validation', () => {
	test('rejects a default guard without authenticate()', () => {
		expect(() => new AuthManager({} as AuthGuard)).toThrow(
			new TypeError('Auth guards require authenticate().'),
		);
		expect(() => new AuthManager(undefined as unknown as AuthGuard)).toThrow(
			new TypeError('Auth guards require authenticate().'),
		);
	});

	test('rejects a named guard without authenticate() and keeps the existing registry', () => {
		const auth = new AuthManager({ authenticate: () => authFixtureOutcome(null) });

		expect(() => auth.registerGuard('api', {} as AuthGuard)).toThrow(
			new TypeError('Auth guards require authenticate().'),
		);
		expect(auth.guardNames()).toEqual(['default']);
	});
});
