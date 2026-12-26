import { expect, test } from 'bun:test';

import { createMetadataAuthManager } from '#bootstrap/auth/metadataAuthManager';
import { roleAllows } from '#core/auth/accessControl';
import {
	absentAuth,
	authenticatedAuth,
	type AuthGuard,
	AuthManager,
	type AuthOutcome,
	CompositeGuard,
	DatabaseTokenGuard,
	invalidAuth,
} from '#core/auth/guard';
import { hasMinimumOrgRole, runWithMembershipSnapshot } from '#core/auth/membershipContext';
import { createMfaSecretCodec } from '#core/crypto/mfaSecret';

import { ApiTokenGuard } from '../helpers/apiTokenGuard';
import { stubSessionGuard } from '../helpers/stubSessionGuard';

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

test('a composite dispatches in order and stops at the first guard that answers', async () => {
	const seen: string[] = [];

	const guard = (name: string, outcome: AuthOutcome): AuthGuard => ({
		schemes: ['Signature'],
		authenticate: () => {
			seen.push(name);

			return outcome;
		},
	});

	const fallback = guard(
		'fallback',
		authenticatedAuth({ isActive: true, authVersion: 0, id: 'fallback' }, 'basic'),
	);

	const auth = new AuthManager(
		new CompositeGuard([
			guard('first', absentAuth),
			guard(
				'second',
				authenticatedAuth({ isActive: true, authVersion: 0, id: 'second' }, 'bearer'),
			),
			fallback,
		]),
	);

	expect(await auth.resolve(request('sIgNaTuRe proof'))).toEqual({
		isActive: true,
		authVersion: 0,
		id: 'second',
	});
	expect(seen).toEqual(['first', 'second']);
	seen.length = 0;
	const absent = new AuthManager(
		new CompositeGuard([guard('first', absentAuth), guard('second', absentAuth), fallback]),
	);

	expect(await absent.resolveWithSource(request('Signature proof'))).toEqual({
		user: { isActive: true, authVersion: 0, id: 'fallback' },
		credentialSource: 'basic',
	});
	expect(seen).toEqual(['first', 'second', 'fallback']);
});

test('explicit credentials cannot select absence guards, even under reserved names', async () => {
	let fallback = 0;

	const auth = new AuthManager(
		new CompositeGuard([
			{ schemes: ['bearer', 'basic', 'Custom'], authenticate: () => absentAuth },
			{
				authenticate: () => {
					fallback++;

					return authenticatedAuth({ isActive: true, authVersion: 0, id: 'browser' }, 'session');
				},
			},
		]),
	);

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

test('scheme snapshots validate and copy what a guard declares', async () => {
	const schemes = ['X_Company+Proof', 'x_company+proof'];

	const auth = new AuthManager({
		schemes,
		authenticate: () =>
			authenticatedAuth({ isActive: true, authVersion: 0, id: 'custom' }, 'guest'),
	});

	schemes.splice(0, schemes.length, 'changed');
	expect(await auth.resolve(request('X_Company+Proof proof'))).toEqual({
		isActive: true,
		authVersion: 0,
		id: 'custom',
	});
	expect(await auth.resolve(request('changed proof'))).toBeNull();

	for (const invalid of [null, 'bearer', [null], ['two words'], [' leading'], new Array(1)]) {
		expect(
			() => new AuthManager({ schemes: invalid as never, authenticate: () => absentAuth }),
		).toThrow('Auth guard schemes must be HTTP scheme tokens or an empty string.');
	}

	const never = new AuthManager({
		schemes: [],
		authenticate: () =>
			authenticatedAuth({ isActive: true, authVersion: 0, id: 'unselected' }, 'session'),
	});

	expect(await never.resolve(request())).toBeNull();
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

		const auth = new AuthManager(
			new CompositeGuard([
				{ schemes: ['custom'], authenticate: () => terminal },
				{
					schemes: ['custom'],
					authenticate: () => {
						later++;

						return authenticatedAuth({ isActive: true, authVersion: 0, id: 'fallback' }, 'session');
					},
				},
			]),
		);

		expect(await auth.authenticate(request('Custom proof'))).toEqual(terminal);
		expect(later).toBe(0);
	}

	const thrown = new Error('Custom credential store unavailable');

	const broken = new AuthManager({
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

test('metadata dispatches native schemes and shares Basic verification', async () => {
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
			mechanisms: ['api', 'basic', 'session'],
			production: true,
			allowDevHeaders: false,
			mfaSecrets: createMfaSecretCodec({ APP_ENV: 'test' }, { required: false }),
			sessionGuard: stubSessionGuard(() => {
				session++;

				return { id: 1, role: 'member', authVersion: 0, isActive: true };
			}),
			abilities: { admin: [], member: [] },
			roleAbilities: () => [],
		},
		async () => false,
	);

	expect((await auth.resolve(request('Bearer opaque')))?.id).toBe(2);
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
