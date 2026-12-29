import { expect, test } from 'bun:test';

import type { AuthUser } from '#core/auth/authContext';
import { authenticateProof } from '#core/auth/authOutcome';
import {
	absentAuth,
	authenticatedAuth,
	AuthManager,
	type AuthOutcome,
	CompositeGuard,
	GuestGuard,
	invalidAuth,
	validatedAuthOutcome,
} from '#core/auth/guard';
import { AuthAccountNotFoundError } from '#core/contracts/authUserDirectory';

import { ApiTokenGuard } from '../helpers/apiTokenGuard';
import { guestGuardOptions } from '../helpers/devAuthHeaders';

const request = (authorization?: string) =>
	new Request('http://example.test/', {
		headers: authorization === undefined ? {} : { authorization },
	});

test('guards distinguish absent, invalid and authenticated proof with provenance', async () => {
	const token = new ApiTokenGuard({
		token: 'valid',
		user: { isActive: true, authVersion: 0, id: 1 },
	});

	expect(token.authenticate(request())).toEqual(absentAuth);
	expect(token.authenticate(request('Bearer'))).toEqual(invalidAuth('bearer'));
	expect(token.authenticate(request('Bearer invalid'))).toEqual(invalidAuth('bearer'));
	expect(token.authenticate(request('Bearer valid'))).toEqual(
		authenticatedAuth({ isActive: true, authVersion: 0, id: 1 }, 'bearer'),
	);
	const auth = new AuthManager(
		new GuestGuard(guestGuardOptions({ APP_ENV: 'local', AUTH_DEV_HEADERS: 'true' })),
	);

	const invalid = request('Unknown proof');

	invalid.headers.set('x-authenticated-user-id', '9');
	expect(await auth.authenticate(invalid)).toEqual(invalidAuth(null));
	for (const header of ['', '   ']) {
		const empty = request(header);

		empty.headers.set('x-authenticated-user-id', '9');
		expect(await auth.authenticate(empty)).toEqual(invalidAuth(null));
	}
});

test('only a positive safe integer identifies an account, wherever the identity enters', async () => {
	const guard = new GuestGuard(guestGuardOptions({ APP_ENV: 'local', AUTH_DEV_HEADERS: 'true' }));

	for (const id of [
		undefined,
		null,
		'',
		'1',
		'external-actor',
		0,
		-1,
		1.5,
		Number.NaN,
		Number.POSITIVE_INFINITY,
		Number.MAX_SAFE_INTEGER + 1,
	]) {
		const user = { isActive: true, authVersion: 0, id } as AuthUser;

		expect(authenticatedAuth(user, 'session')).toEqual(invalidAuth('session'));
		expect(() =>
			validatedAuthOutcome({ status: 'authenticated', user, credentialSource: 'session' }),
		).toThrow('Invalid authentication outcome.');
	}

	for (const header of [
		'0',
		'01',
		'-1',
		'+1',
		'1.0',
		'1e2',
		'0x10',
		'external-actor',
		'9007199254740992',
	]) {
		const proof = request();

		proof.headers.set('x-authenticated-user-id', header);
		expect(await guard.authenticate(proof)).toEqual(invalidAuth('guest'));
	}
});

test('composite stops on invalid/error outcomes and never consults a weaker guard', async () => {
	for (const outcome of [
		invalidAuth('session'),
		{ status: 'error', user: null, credentialSource: 'session', error: undefined } as const,
	]) {
		let later = 0;

		const composite = new CompositeGuard([
			{ authenticate: () => outcome },
			{
				authenticate: () => {
					later++;

					return authenticatedAuth({ isActive: true, authVersion: 0, id: 2 }, 'guest');
				},
			},
		]);

		expect(await composite.authenticate(request())).toEqual(outcome);
		expect(later).toBe(0);
	}
});

test('missing accounts deny while operational failures retain exact unknown errors', async () => {
	for (const error of [
		new AuthAccountNotFoundError(),
		new Error('directory failed'),
		undefined,
		null,
		false,
		0,
		'',
	]) {
		const outcome = await authenticateProof(
			'session',
			() => true,
			async () => {
				throw error;
			},
		);

		if (error instanceof AuthAccountNotFoundError) {
			expect(outcome).toEqual(invalidAuth('session'));
		} else {
			expect(outcome.status).toBe('error');

			if (outcome.status !== 'error') {
				throw new Error('Expected error outcome');
			}

			expect(Object.hasOwn(outcome, 'error')).toBe(true);
			expect(outcome.error).toBe(error);
		}
	}
});

test('malformed custom outcomes cannot establish identity or advance a composite', async () => {
	for (const malformed of [
		null,
		'authenticated',
		{ status: 'absent', user: { id: 'injected' }, credentialSource: null },
		{ status: 'authenticated', user: null, credentialSource: 'bearer' },
		{ status: 'authenticated', user: { role: 'admin' }, credentialSource: 'bearer' },
		{ status: 'authenticated', user: { id: 1 }, credentialSource: 'unknown' },
		{ status: 'unknown', user: { id: 1 }, credentialSource: 'session' },
		{ status: 'error', user: null, credentialSource: 'session' },
	]) {
		let later = 0;

		const manager = new AuthManager(
			new CompositeGuard([
				{ authenticate: () => malformed as unknown as AuthOutcome },
				{
					authenticate: () => {
						later++;

						return authenticatedAuth({ isActive: true, authVersion: 0, id: 1 }, 'guest');
					},
				},
			]),
		);

		const result = await manager.authenticate(request());

		expect(result.status).toBe('error');
		expect(later).toBe(0);
		await expect(manager.resolve(request())).rejects.toBeInstanceOf(TypeError);
	}
});

test('malformed supplied browser cookies cannot downgrade to a development principal', async () => {
	const { CookieSessionGuard, CookieSessionStore } = await import('#bootstrap/web/session');

	const store = new CookieSessionStore({
		selected: {} as never,
		policy: {} as never,
		secret: 'fixture-cookie-signing-secret',
		production: false,
		workspaces: false,
	});

	const session = new CookieSessionGuard(store);

	const guest = new GuestGuard(guestGuardOptions({ APP_ENV: 'local', AUTH_DEV_HEADERS: 'true' }));

	const auth = new AuthManager(new CompositeGuard([session, guest]));

	for (const cookie of [
		'strata_session=%ZZ',
		'strata_session=',
		'strata_session=invalid',
		'strata_session',
		'theme=dark; strata_session=%ZZ',
	]) {
		const proof = new Request('http://example.test/', {
			headers: { cookie, 'x-authenticated-user-id': '2' },
		});

		expect(await auth.authenticate(proof)).toEqual(invalidAuth('session'));
	}

	const unrelated = new Request('http://example.test/', {
		headers: { cookie: 'theme=dark', 'x-authenticated-user-id': '2' },
	});

	expect((await auth.authenticate(unrelated)).status).toBe('authenticated');
});
