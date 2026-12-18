import { expect, test } from 'bun:test';

import { resolveUserId } from '@getstrata/core/auth/accessControl';
import {
	type AuthUser,
	runWithAuthContext,
	runWithAuthUser,
} from '@getstrata/core/auth/authContext';
import {
	absentAuth,
	authenticatedAuth,
	AuthManager,
	DatabaseTokenGuard,
	GuestGuard,
	invalidAuth,
} from '@getstrata/core/auth/guard';
import { tokenCan } from '@getstrata/core/auth/tokenAbilityChecker';
import { ForbiddenError } from '@getstrata/core/errors/http';

const roleAbilities = (role: string): readonly string[] =>
	role === 'admin' ? ['*'] : role === 'member' ? ['profile:read', 'documents:read'] : [];

const request = (scheme?: 'Basic' | 'Bearer') =>
	new Request('https://auth.test/', {
		headers: scheme ? { authorization: `${scheme} synthetic-proof` } : {},
	});

for (const source of ['session', 'basic', 'bearer'] as const) {
	test(`${source}: manager supplies a copied principal with current role grants`, async () => {
		const principal: AuthUser = { isActive: true, authVersion: 0, id: 7, role: 'member' };

		const guard = {
			schemes: [source === 'session' ? '' : source],
			authenticate: () => authenticatedAuth(principal, source),
		};

		const auth = new AuthManager(guard, { roleAbilities });

		if (source !== 'session') {
			auth.registerGuard(source === 'bearer' ? 'api' : 'basic', guard);
		}

		const req = request(source === 'session' ? undefined : source === 'basic' ? 'Basic' : 'Bearer');

		const result = await auth.resolveWithSource(req);

		expect(result.credentialSource).toBe(source);
		expect(result.user?.abilities).toEqual(['profile:read', 'documents:read']);
		expect(result.user).not.toBe(principal);
		expect(principal.abilities).toBeUndefined();
		expect(tokenCan(result.user, 'profile:read')).toBe(true);
		expect(tokenCan(result.user, 'documents:write')).toBe(false);
	});
}

test('development headers do not default missing or unknown roles to member', () => {
	const guard = new GuestGuard({
		production: false,
		allowDevHeaders: true,
		abilities: { admin: ['manage'], member: ['read'] },
	});

	for (const role of ['', 'owner', 'member', 'admin']) {
		const user = guard.resolve(
			new Request('https://auth.test/', {
				headers: {
					'x-authenticated-user-id': '7',
					...(role ? { 'x-authenticated-user-role': role } : {}),
				},
			}),
		);

		expect(user?.abilities).toEqual(
			role === 'admin' ? ['manage'] : role === 'member' ? ['read'] : [],
		);
	}
});

test('guests stay anonymous while dev-header principals receive role grants', async () => {
	let resolutions = 0;

	const guard = new GuestGuard({
		production: false,
		allowDevHeaders: true,
		abilities: { admin: ['old'], member: ['old'] },
	});

	const auth = new AuthManager(guard, {
		roleAbilities: (role) => {
			resolutions++;

			return roleAbilities(role);
		},
	});

	expect(await auth.resolve(request())).toBeNull();
	expect(resolutions).toBe(0);
	const result = await auth.resolve(
		new Request('https://auth.test/', {
			headers: { 'x-authenticated-user-id': '7', 'x-authenticated-user-role': 'member' },
		}),
	);

	expect(result?.abilities).toEqual(['profile:read', 'documents:read']);
	expect(resolutions).toBe(1);
});

test('opaque capabilities narrow to the current role on every request', async () => {
	let role = 'admin';

	let claims: readonly string[] = ['*'];

	const guard = new DatabaseTokenGuard({
		resolveUserFromToken: async () => ({
			isActive: true,
			authVersion: 0,
			id: 7,
			role,
			abilities: claims,
			tokenId: 3,
		}),
	});

	const auth = new AuthManager(guard, { roleAbilities });

	const req = request('Bearer');

	expect((await auth.resolve(req))?.abilities).toEqual(['*']);
	role = 'member';
	const demoted = await auth.resolve(req);

	expect(demoted?.abilities).toEqual(['profile:read', 'documents:read']);
	expect(tokenCan(demoted, 'documents:write')).toBe(false);
	claims = ['documents:read', 'documents:write'];
	expect((await auth.resolve(req))?.abilities).toEqual(['documents:read']);
	role = 'admin';
	expect((await auth.resolve(req))?.abilities).toEqual(['documents:read', 'documents:write']);
	expect(tokenCan(await auth.resolve(req), 'unclaimed:ability')).toBe(false);
	expect(claims).toEqual(['documents:read', 'documents:write']);

	claims = [];
	expect((await auth.resolve(req))?.abilities).toEqual([]);
	role = 'unregistered';
	claims = ['*'];
	expect((await auth.resolve(req))?.abilities).toEqual([]);
});

test('an opaque token without capabilities is not upgraded to full role privileges', async () => {
	const guard = new DatabaseTokenGuard({
		resolveUserFromToken: async () => ({
			isActive: true,
			authVersion: 0,
			id: 7,
			role: 'admin',
			tokenId: 3,
		}),
	});

	const auth = new AuthManager(guard, { roleAbilities });

	expect((await auth.resolve(request('Bearer')))?.abilities).toEqual([]);
});

test('named and shared guards retain the ability policy of each manager', async () => {
	const principal: AuthUser = {
		isActive: true,
		authVersion: 0,
		id: 7,
		role: 'member',
		tokenId: 3,
		abilities: ['*'],
	};

	const guard = {
		schemes: ['bearer'],
		authenticate: () => authenticatedAuth(principal, 'bearer'),
	};

	const first = new AuthManager(
		{ authenticate: () => absentAuth },
		{
			roleAbilities: () => ['first:read'],
		},
	).registerGuard('api', guard);

	const second = new AuthManager(
		{ authenticate: () => absentAuth },
		{
			roleAbilities: () => ['second:read'],
		},
	).registerGuard('api', guard);

	const [a, b] = await Promise.all([
		first.use('api').authenticate(request('Bearer')),
		second.use('api').authenticate(request('Bearer')),
	]);

	expect(a.status).toBe('authenticated');
	expect(b.status).toBe('authenticated');
	expect(a.user?.abilities).toEqual(['first:read']);
	expect(b.user?.abilities).toEqual(['second:read']);
	expect(principal.abilities).toEqual(['*']);
	expect(first.use('api')).toBe(first.use('api'));
});

test('ambient bearer principals retain their credential capability limits', async () => {
	const principal: AuthUser = {
		isActive: true,
		authVersion: 0,
		id: 7,
		role: 'member',
		tokenId: 3,
		abilities: ['*'],
	};

	const auth = new AuthManager({ authenticate: () => absentAuth }, { roleAbilities });

	for (const source of ['bearer', null] as const) {
		await runWithAuthContext(principal, source, async () => {
			expect((await auth.resolve())?.abilities).toEqual(['profile:read', 'documents:read']);
		});
	}

	expect(principal.abilities).toEqual(['*']);
	await runWithAuthUser(null, async () => expect(await auth.resolve()).toBeNull());
});

test('role grants are refreshed outside the cached one-use Basic proof', async () => {
	let proofs = 0;

	let grants: readonly string[] = ['first:read'];

	const guard = {
		schemes: ['basic'],
		authenticate: () => {
			proofs++;

			return authenticatedAuth({ isActive: true, authVersion: 0, id: 7, role: 'member' }, 'basic');
		},
	};

	const auth = new AuthManager(
		{ authenticate: () => absentAuth },
		{
			roleAbilities: () => grants,
		},
	).registerGuard('basic', guard);

	const req = request('Basic');

	expect((await auth.resolve(req))?.abilities).toEqual(['first:read']);
	grants = ['second:read'];
	expect((await auth.requireUser(req)).abilities).toEqual(['second:read']);
	expect(await auth.check(req)).toBe(true);
	expect(proofs).toBe(1);
	await auth.resolve(request('Basic'));
	expect(proofs).toBe(2);
});

test('configuration and principal grants stay isolated from caller mutation', async () => {
	const grants = ['profile:read'];

	const options = { roleAbilities: () => grants };

	const principal: AuthUser = { isActive: true, authVersion: 0, id: 7, role: 'member' };

	const auth = new AuthManager(
		{ authenticate: () => authenticatedAuth(principal, 'session') },
		options,
	);

	options.roleAbilities = () => ['*'];
	const user = await auth.requireUser(request());

	grants.push('later:grant');
	expect(user.abilities).toEqual(['profile:read']);
	expect(Object.isFrozen(user.abilities)).toBe(true);
	expect(principal.abilities).toBeUndefined();
});

test('resolver and capability errors cannot trigger authentication fallback', async () => {
	const failure = new Error('role policy unavailable');

	let failing = true;

	let proofs = 0;

	const auth = new AuthManager(
		{ authenticate: () => absentAuth },
		{
			roleAbilities: () => {
				if (failing) {
					throw failure;
				}

				return ['profile:read'];
			},
		},
	).registerGuard('basic', {
		schemes: ['basic'],
		authenticate: () => {
			proofs++;

			return authenticatedAuth({ isActive: true, authVersion: 0, id: 7, role: 'member' }, 'basic');
		},
	});

	const req = request('Basic');

	await expect(auth.resolve(req)).rejects.toBe(failure);
	failing = false;
	expect((await auth.resolve(req))?.abilities).toEqual(['profile:read']);
	expect(proofs).toBe(1);

	for (const abilities of ['*', null, ['*', 42]]) {
		const malformed = new AuthManager(
			{ authenticate: () => absentAuth },
			{
				roleAbilities,
			},
		).registerGuard('api', {
			schemes: ['bearer'],
			authenticate: () =>
				authenticatedAuth(
					{ isActive: true, authVersion: 0, id: 7, role: 'admin', abilities: abilities as never },
					'bearer',
				),
		});

		const outcome = await malformed.authenticate(request('Bearer'));

		expect(outcome.status).toBe('error');
		expect(outcome.user).toBeNull();

		if (outcome.status === 'error') {
			expect(outcome.error).toBeInstanceOf(TypeError);
		}
	}
});

test('failed credentials bypass role resolution and session fallback', async () => {
	let grants = 0;

	let fallback = 0;

	const auth = new AuthManager(
		{
			authenticate: () => {
				fallback++;

				return authenticatedAuth(
					{ isActive: true, authVersion: 0, id: 99, role: 'admin' },
					'session',
				);
			},
		},
		{
			roleAbilities: () => {
				grants++;

				return ['*'];
			},
		},
	).registerGuard('api', {
		schemes: ['bearer'],
		authenticate: () => invalidAuth('bearer'),
	});

	const outcome = await auth.authenticate(request('Bearer'));

	expect(outcome).toEqual(invalidAuth('bearer'));
	expect(grants).toBe(0);
	expect(fallback).toBe(0);
});

test('non-numeric principals receive 403 from numeric authorization', async () => {
	const auth = new AuthManager(
		{
			authenticate: () =>
				authenticatedAuth(
					{ isActive: true, authVersion: 0, id: 'external-actor', role: 'member' },
					'session',
				),
		},
		{ roleAbilities },
	);

	const user = await auth.requireUser(request());

	expect(user.id).toBe('external-actor');
	expect(() => resolveUserId(user)).toThrow(ForbiddenError);
	try {
		resolveUserId(user);
	} catch (error) {
		expect(error).toMatchObject({ status: 403 });
	}
});

test('invalid resolver configuration fails closed and missing roles are explicit', async () => {
	expect(
		() =>
			new AuthManager(
				{ authenticate: () => absentAuth },
				{
					roleAbilities: 42 as never,
				},
			),
	).toThrow(TypeError);

	const invalid = new AuthManager(
		{
			authenticate: () =>
				authenticatedAuth({ isActive: true, authVersion: 0, id: 7, role: 'member' }, 'session'),
		},
		{ roleAbilities: () => '*' as never },
	);

	expect((await invalid.authenticate(request())).status).toBe('error');
	const seen: string[] = [];

	const missing = new AuthManager(
		{
			authenticate: () => authenticatedAuth({ isActive: true, authVersion: 0, id: 7 }, 'session'),
		},
		{
			roleAbilities: (role) => {
				seen.push(role);

				return [];
			},
		},
	);

	expect((await missing.resolve(request()))?.abilities).toEqual([]);
	expect(seen).toEqual(['']);
});
