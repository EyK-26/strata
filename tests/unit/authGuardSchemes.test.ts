import { expect, test } from 'bun:test';

import { createMetadataAuthManager } from '@getstrata/bootstrap/auth/metadataAuthManager';
import { roleAllows } from '@getstrata/core/auth/accessControl';
import {
	absentAuth,
	ApiTokenGuard,
	authenticatedAuth,
	type AuthGuard,
	AuthManager,
	type AuthOutcome,
	CompositeGuard,
	DatabaseTokenGuard,
	invalidAuth,
} from '@getstrata/core/auth/guard';
import { signJwt } from '@getstrata/core/auth/jwt';
import {
	hasMinimumOrgRole,
	runWithMembershipSnapshot,
} from '@getstrata/core/auth/membershipContext';
import { createMfaSecretCodec } from '@getstrata/core/crypto/mfaSecret';

const request = (authorization?: string) =>
	new Request('https://auth.example.test/', {
		headers: authorization === undefined ? {} : { authorization },
	});

test('the opaque token guard can use a dedicated scheme without enabling session fallback', async () => {
	const principal = { id: 7, isActive: true, authVersion: 0 };

	const calls: string[] = [];

	const directory = {
		async resolveUserFromToken(token: string) {
			calls.push(token);

			return token === 'opaque' ? principal : null;
		},
	};

	const auth = new AuthManager(new DatabaseTokenGuard(directory, 'Token'));

	expect(await auth.authenticate(request('tOkEn opaque'))).toEqual(
		authenticatedAuth(principal, 'bearer'),
	);
	expect(await auth.authenticate(request('Token rejected'))).toEqual(invalidAuth('bearer'));
	expect(await auth.authenticate(request('Token'))).toEqual(invalidAuth('bearer'));
	expect(await auth.authenticate(request('Bearer opaque'))).toEqual(invalidAuth('bearer'));
	expect(calls).toEqual(['opaque', 'rejected']);
	expect(() => new DatabaseTokenGuard(directory, 'Basic')).toThrow('scheme');
});

test('arbitrary guard names dispatch in registration order before the fallback', async () => {
	const seen: string[] = [];

	const guard = (name: string, outcome: AuthOutcome): AuthGuard => ({
		schemes: ['Signature'],
		authenticate: () => {
			seen.push(name);

			return outcome;
		},
	});

	const auth = new AuthManager(
		guard(
			'fallback',
			authenticatedAuth({ isActive: true, authVersion: 0, id: 'fallback' }, 'basic'),
		),
	);

	auth.registerGuard('z-custom', guard('first', absentAuth));
	auth.registerGuard(
		'a-custom',
		guard('second', authenticatedAuth({ isActive: true, authVersion: 0, id: 'second' }, 'bearer')),
	);
	expect(await auth.resolve(request('sIgNaTuRe proof'))).toEqual({
		isActive: true,
		authVersion: 0,
		id: 'second',
	});
	expect(seen).toEqual(['first', 'second']);
	expect(auth.guardNames()).toEqual(['default', 'z-custom', 'a-custom']);

	seen.length = 0;
	auth.registerGuard(
		'z-custom',
		guard(
			'replacement',
			authenticatedAuth({ isActive: true, authVersion: 0, id: 'replacement' }, null),
		),
	);
	expect(await auth.resolve(request('Signature proof'))).toEqual({
		isActive: true,
		authVersion: 0,
		id: 'replacement',
	});
	expect(seen).toEqual(['replacement']);
	seen.length = 0;
	auth.registerGuard('z-custom', guard('first', absentAuth));
	auth.registerGuard('a-custom', guard('second', absentAuth));
	expect(await auth.resolveWithSource(request('Signature proof'))).toEqual({
		user: { isActive: true, authVersion: 0, id: 'fallback' },
		credentialSource: 'basic',
	});
	expect(seen).toEqual(['first', 'second', 'fallback']);
});

test('explicit credentials cannot select absence guards, even under reserved names', async () => {
	let fallback = 0;

	const auth = new AuthManager({
		authenticate: () => {
			fallback++;

			return authenticatedAuth({ isActive: true, authVersion: 0, id: 'browser' }, 'session');
		},
	});

	auth.registerGuard('api', {
		schemes: ['bearer', 'basic', 'Custom'],
		authenticate: () => absentAuth,
	});
	for (const [header, expected] of [
		['Bearer proof', 'bearer'],
		['Basic proof', 'basic'],
		['Custom proof', null],
		['Unknown proof', null],
		['', null],
		['   ', null],
	] as const) {
		expect(await auth.authenticate(request(header))).toEqual(invalidAuth(expected));
	}

	expect(fallback).toBe(0);
	expect(await auth.resolve(request())).toEqual({ isActive: true, authVersion: 0, id: 'browser' });
	expect(fallback).toBe(1);
	const empty = new CompositeGuard([]);

	expect(empty.schemes).toEqual([]);
	expect(await empty.authenticate(request())).toBe(absentAuth);
	expect(await new AuthManager(empty).authenticate(request())).toBe(absentAuth);
});

test('scheme snapshots validate metadata and retain explicit named use', async () => {
	const schemes = ['X_Company+Proof', 'x_company+proof'];

	const guard = {
		schemes,
		authenticate: () =>
			authenticatedAuth({ isActive: true, authVersion: 0, id: 'custom' }, 'guest'),
	};

	const auth = new AuthManager({ authenticate: () => absentAuth }).registerGuard(
		'arbitrary',
		guard,
	);

	schemes.splice(0, schemes.length, 'changed');
	expect(await auth.resolve(request('X_Company+Proof proof'))).toEqual({
		isActive: true,
		authVersion: 0,
		id: 'custom',
	});
	expect(await auth.resolve(request('changed proof'))).toBeNull();

	for (const invalid of [null, 'bearer', [null], ['two words'], [' leading'], new Array(1)]) {
		expect(() =>
			auth.registerGuard('arbitrary', {
				schemes: invalid as never,
				authenticate: () => absentAuth,
			}),
		).toThrow('Auth guard schemes must be HTTP scheme tokens or an empty string.');
		expect(auth.use('arbitrary')).toBe(guard);
	}

	const named = {
		schemes: [],
		authenticate: () =>
			authenticatedAuth({ isActive: true, authVersion: 0, id: 'named-only' }, 'session'),
	};

	auth.registerGuard('manual', named);
	expect(await auth.resolve(request())).toBeNull();
	expect(await auth.use('manual').authenticate(request('Unknown proof'))).toEqual(
		authenticatedAuth({ isActive: true, authVersion: 0, id: 'named-only' }, 'session'),
	);
});

test('nested composites and aliases share work only within one attempt', async () => {
	let calls = 0;

	const expensive: AuthGuard = {
		schemes: ['Custom'],
		async authenticate() {
			calls++;

			return absentAuth;
		},
	};

	const inner = new CompositeGuard([expensive, expensive]);

	const children = [inner, expensive];

	const outer = new CompositeGuard(children);

	children.push(
		new ApiTokenGuard({ token: 'late', user: { isActive: true, authVersion: 0, id: 'late' } }),
	);
	const success = {
		schemes: ['custom'],
		authenticate: () =>
			authenticatedAuth({ isActive: true, authVersion: 0, id: 'accepted' }, 'bearer'),
	};

	const auth = new AuthManager(new CompositeGuard([outer, expensive, success]));

	auth.registerGuard('unrelated-name', expensive).registerGuard('nested-alias', inner);
	expect(await auth.resolve(request('Custom proof'))).toEqual({
		isActive: true,
		authVersion: 0,
		id: 'accepted',
	});
	expect(calls).toBe(1);
	expect(await inner.authenticate(request('Custom proof'))).toBe(absentAuth);
	expect(calls).toBe(2);
	await Promise.all([
		auth.resolve(request('Custom first')),
		auth.resolve(request('Custom second')),
	]);
	expect(calls).toBe(4);
	expect(await outer.authenticate(request('Bearer late'))).toBe(absentAuth);
	expect(outer.schemes).toEqual(['custom']);
});

test('custom composite overrides and terminal outcomes retain return semantics', async () => {
	const failure = { status: 'error', user: null, credentialSource: 'basic', error: null } as const;

	let child = 0;

	class CustomComposite extends CompositeGuard {
		override async authenticate(): Promise<AuthOutcome> {
			return failure;
		}
	}

	const composite = new CustomComposite([
		{
			schemes: ['custom'],
			authenticate: () => {
				child++;

				return authenticatedAuth({ isActive: true, authVersion: 0, id: 'must-not-run' }, null);
			},
		},
	]);

	expect(await new AuthManager(composite).authenticate(request('Custom proof'))).toBe(failure);
	expect(child).toBe(0);
	for (const terminal of [
		invalidAuth('bearer'),
		failure,
		authenticatedAuth({ isActive: true, authVersion: 0, id: 'custom' }, 'guest'),
	]) {
		let later = 0;

		const auth = new AuthManager({
			schemes: ['custom'],
			authenticate: () => {
				later++;

				return authenticatedAuth({ isActive: true, authVersion: 0, id: 'fallback' }, 'session');
			},
		}).registerGuard('chosen', { schemes: ['custom'], authenticate: () => terminal });

		expect(await auth.authenticate(request('Custom proof'))).toEqual(terminal);
		expect(later).toBe(0);
	}

	const thrown = new Error('Custom credential store unavailable');

	const broken = new AuthManager(composite).registerGuard('failing', {
		schemes: ['custom'],
		authenticate: () => {
			throw thrown;
		},
	});

	const outcome = await broken.authenticate(request('Custom proof'));

	expect(outcome).toEqual({
		status: 'error',
		user: null,
		credentialSource: null,
		error: thrown,
	});
	await expect(broken.resolve(request('Custom proof'))).rejects.toBe(thrown);
});

test('named role-scoped wrappers carry declarations into another manager', async () => {
	const first = new AuthManager(
		{ authenticate: () => absentAuth },
		{ roleAbilities: () => ['documents:read'] },
	).registerGuard('warehouse', {
		schemes: ['Custom'],
		authenticate: () =>
			authenticatedAuth(
				{ isActive: true, authVersion: 0, id: 1, role: 'member', abilities: ['*'] },
				'bearer',
			),
	});

	const scoped = first.use('warehouse');

	expect(scoped.schemes).toEqual(['custom']);
	expect(first.use('warehouse')).toBe(scoped);
	const second = new AuthManager(scoped);

	expect((await second.resolve(request('Custom proof')))?.abilities).toEqual(['documents:read']);
	const empty = new AuthManager(new CompositeGuard([]), { roleAbilities: () => [] });

	expect(await empty.use().authenticate(request())).toBe(absentAuth);

	let calls = 0;

	const leaf: AuthGuard = {
		schemes: ['custom'],
		authenticate: () => {
			calls++;

			return absentAuth;
		},
	};

	const nested = new CompositeGuard([leaf]);

	const source = new AuthManager(nested, { roleAbilities: () => [] });

	const target = new AuthManager(new CompositeGuard([source.use(), nested, leaf]));

	expect(await target.authenticate(request('Custom proof'))).toEqual(invalidAuth(null));
	expect(calls).toBe(1);
});

test('metadata dispatches native schemes and shares Basic verification', async () => {
	const secret = 'declared-schemes-fixture-signing-key-at-least-32-bytes';

	let basic = 0;

	let session = 0;

	const auth = createMetadataAuthManager(
		{
			findByIdOrThrow: async (id) => ({ id, role: 'member', is_active: true, auth_version: 0 }),
			resolveUserFromToken: async (token) =>
				token === 'opaque' ? { isActive: true, authVersion: 0, id: 2 } : null,
			verifyCredentials: async (email, password) => {
				basic++;

				return email === 'member@example.test' && password === 'correct'
					? { isActive: true, authVersion: 0, id: 3 }
					: null;
			},
		},
		{
			mechanisms: ['api', 'jwt', 'basic', 'session'],
			production: true,
			allowDevHeaders: false,
			jwtSecret: secret,
			mfaSecrets: createMfaSecretCodec({ APP_ENV: 'test', FEATURE_MFA: 'false' }),
			hasSessionCredential: () => true,
			readSession: () => {
				session++;

				return { userId: 1, role: 'member', authVersion: 0, issuedAt: Date.now() };
			},
			abilities: { admin: [], member: [] },
			roleAbilities: () => [],
		},
		async () => false,
	);

	expect((await auth.resolve(request('Bearer opaque')))?.id).toBe(2);
	expect(
		(await auth.resolve(request(`Bearer ${signJwt({ sub: 4, authVersion: 0 }, { secret })}`)))?.id,
	).toBe(4);
	const proof = request(`Basic ${btoa('member@example.test:correct')}`);

	expect(await auth.check(proof)).toBe(true);
	expect((await auth.requireUser(proof)).id).toBe(3);
	expect(basic).toBe(1);
	expect(session).toBe(0);
	expect((await auth.resolve(request()))?.id).toBe(1);
	expect(session).toBe(1);
});

test('membership context uses the same organization role ordering as direct authorization', () => {
	for (const role of ['member', 'admin', 'owner'] as const) {
		runWithMembershipSnapshot([{ organization_id: 1, role }], () => {
			for (const minimum of ['member', 'admin', 'owner'] as const) {
				expect(hasMinimumOrgRole(1, minimum)).toBe(roleAllows(role, minimum));
			}

			expect(hasMinimumOrgRole(2, 'member')).toBe(false);
		});
	}

	expect(hasMinimumOrgRole(1, 'member')).toBe(false);
});
