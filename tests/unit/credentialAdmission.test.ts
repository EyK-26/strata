import { expect, mock, test } from 'bun:test';

import { BasicAuthGuard, CredentialAdmissionError } from '@getstrata/core/auth/basicAuthGuard';
import { createMfaSecretCodec } from '@getstrata/core/crypto/mfaSecret';
import { createMemoryThrottleStore } from '@getstrata/core/http/memoryThrottleMiddleware';
import { runWithRequestMeta } from '@getstrata/core/http/requestMetaContext';
import {
	createCredentialAdmission,
	type ThrottleStore,
} from '@getstrata/core/http/throttleMiddleware';
import { runWithTenant } from '@getstrata/core/tenant/tenantContext';

import {
	assertCredentialReservations,
	assertSeparateCredentialPurposes,
} from '../helpers/credentialReservationContract';

const policy = { maxAttempts: 1, decaySeconds: 60, namespace: 'credential-tests' };

test('memory reservations refund only an admitted attempt in the original window', async () => {
	let now = 0;

	const store = createMemoryThrottleStore({ now: () => now });

	try {
		await assertCredentialReservations(
			store,
			async () => {
				now += 30_000;
			},
			'memory-reservations',
		);
	} finally {
		store.dispose();
	}
});

test('memory login and recovery purposes keep separate budgets', async () => {
	const store = createMemoryThrottleStore();

	try {
		await assertSeparateCredentialPurposes(store, 'memory-purposes');
	} finally {
		store.dispose();
	}
});

test('one application counts normalized accounts and trusted IPs in separate buckets', async () => {
	const counts = new Map<string, number>();

	const store: ThrottleStore = {
		async attempt(key, { maxAttempts, scope, overflow }) {
			expect(overflow).toBeUndefined();
			expect(key).toMatch(new RegExp(`^credential-tests:${scope}:[a-f0-9]{64}$`));
			const count = (counts.get(key) ?? 0) + 1;

			counts.set(key, count);

			return count > maxAttempts ? 'limited' : 'allowed';
		},
		dispose() {},
	};

	const admit = createCredentialAdmission(store, policy);

	const probe = (
		path: string,
		method: string,
		ipAddress: string,
		account: string,
		tenantId: number,
	) =>
		runWithTenant({ id: tenantId, slug: `tenant-${tenantId}` }, () =>
			runWithRequestMeta({ ipAddress, userAgent: null, routeTemplate: path }, () =>
				admit(
					new Request(`https://api.test${path}`, {
						method,
						headers: { 'x-forwarded-for': '192.0.2.99' },
					}),
					account,
				),
			),
		);

	expect(await probe('/login', 'POST', '203.0.113.1', ' User@Example.Test ', 1)).toBeUndefined();
	const pairDenied = await probe(
		'/login/mfa',
		'POST',
		'::ffff:203.0.113.1',
		'user@example.test',
		2,
	);

	expect(pairDenied?.status).toBe(429);
	expect(pairDenied?.headers.get('retry-after')).toBe('60');
	expect(await probe('/basic', 'GET', '203.0.113.1', 'other@example.test', 3)).toBeUndefined();

	for (const suffix of [2, 3, 4, 5]) {
		expect(
			await probe('/login', 'POST', '203.0.113.' + suffix, 'user@example.test', 2),
		).toBeUndefined();
	}

	expect((await probe('/login', 'POST', '203.0.113.6', 'user@example.test', 1))?.status).toBe(429);

	for (let account = 0; account < 7; account++) {
		expect(
			await probe('/basic', 'GET', '203.0.113.1', 'other-' + account + '@example.test', 3),
		).toBeUndefined();
	}

	expect((await probe('/basic', 'GET', '203.0.113.1', 'untouched@example.test', 3))?.status).toBe(
		429,
	);
	// A refused address never spends the otherwise unused account's budget.
	expect(await probe('/basic', 'GET', '203.0.113.7', 'untouched@example.test', 3)).toBeUndefined();
});

test('missing account identifiers debit only the transport address', async () => {
	const attempt = mock(async (_key: string): Promise<'allowed'> => 'allowed');

	const admit = createCredentialAdmission({ attempt, dispose() {} }, policy);

	expect(await admit(new Request('https://api.test/login'), ' ')).toBeUndefined();
	expect(attempt).toHaveBeenCalledTimes(1);
	expect(attempt.mock.calls[0]?.[0]).toMatch(/:credential-v3-ip:/);
});

test('a failed store refuses before credential verification', async () => {
	const request = new Request('https://api.test/login');

	for (const attempt of [
		async (): Promise<'unavailable'> => 'unavailable',
		async (): Promise<never> => {
			throw new Error('store failure');
		},
	]) {
		const admit = createCredentialAdmission({ attempt, dispose() {} }, policy);

		expect((await admit(request, 'user@example.test'))?.status).toBe(503);
	}

	expect(() =>
		createCredentialAdmission(
			{ attempt: async () => 'allowed', dispose() {} },
			{ ...policy, maxAttempts: -1 },
		),
	).toThrow('maxAttempts');
});

test('Basic admission is opt-in and runs before account lookup and password verification', async () => {
	const findByEmail = mock(async () => null);

	const verifyCredentials = mock(async () => null);

	const options = {
		accounts: {
			async findByIdOrThrow() {
				throw new Error('Unexpected account lookup');
			},
		},
		mfaSecrets: createMfaSecretCodec({ FEATURE_MFA: 'false' }),
		persistRecovery: async () => true,
		emailLookup: { findByEmail },
		credentials: { verifyCredentials },
	};

	const request = new Request('https://api.test/basic', {
		headers: { authorization: `Basic ${btoa('user@example.test:password')}` },
	});

	const refusal = Response.json({ error: 'Denied' }, { status: 429 });

	const credentialAdmission = mock(async (_request: Request, _account?: string | null) => refusal);

	const guard = new BasicAuthGuard({ ...options, credentialAdmission });

	expect((await guard.authenticate(new Request('https://api.test/basic'))).status).toBe('absent');
	expect(credentialAdmission).not.toHaveBeenCalled();
	const denied = await guard.authenticate(request);

	expect(denied.status).toBe('error');

	if (denied.status !== 'error') {
		throw new Error('Credential admission did not refuse authentication.');
	}

	expect(denied.error).toBeInstanceOf(CredentialAdmissionError);

	if (denied.error instanceof CredentialAdmissionError) {
		expect(denied.error.response).toBe(refusal);
	}

	expect(credentialAdmission).toHaveBeenCalledWith(
		request,
		'user@example.test',
		expect.any(Function),
	);
	expect(findByEmail).not.toHaveBeenCalled();
	expect(verifyCredentials).not.toHaveBeenCalled();
	expect((await new BasicAuthGuard(options).authenticate(request)).status).toBe('invalid');
	expect(findByEmail).toHaveBeenCalledWith('user@example.test');
	expect(verifyCredentials).toHaveBeenCalledWith('user@example.test', 'password');
});
