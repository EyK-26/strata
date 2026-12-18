import { afterEach, describe, expect, spyOn, test } from 'bun:test';

import { BasicAuthGuard } from '@getstrata/core/auth/basicAuthGuard';
import { hashPassword, verifyAccountPassword } from '@getstrata/core/auth/password';
import type { AuthUserRecord } from '@getstrata/core/contracts/authUserDirectory';
import { createMfaSecretCodec } from '@getstrata/core/crypto/mfaSecret';

import { authenticatePasswordAccount } from '../../../src/bootstrap/auth/accountWorkflows';

const mfaSecrets = createMfaSecretCodec({ ...process.env, FEATURE_MFA: 'false' });

const verify = spyOn(Bun.password, 'verify');

afterEach(() => {
	verify.mockClear();
});

function passwordParameters(hash: unknown) {
	return String(hash).split('$').slice(1, 4);
}

function basicRequest(username: string, password: string): Request {
	return new Request('http://localhost/account', {
		headers: { authorization: `Basic ${btoa(`${username}:${password}`)}` },
	});
}

function basicGuardFor(record: AuthUserRecord | null): BasicAuthGuard {
	return new BasicAuthGuard({
		mfaSecrets,
		accounts: {
			async findByIdOrThrow() {
				throw new Error('not used');
			},
		},
		emailLookup: {
			async findByEmail() {
				return record;
			},
		},
		persistRecovery: async () => true,
	});
}

describe('password checks do equal work whether or not an account exists', () => {
	test('a missing hash is still verified at the production Argon2id cost', async () => {
		const realCost = passwordParameters(await hashPassword('correct horse'));

		expect(await verifyAccountPassword('guess', null)).toBe(false);
		expect(await verifyAccountPassword('guess', undefined)).toBe(false);
		expect(verify).toHaveBeenCalledTimes(2);
		expect(realCost).toEqual(['argon2id', 'v=19', 'm=19456,t=2,p=1']);
		expect(passwordParameters(verify.mock.calls[0]?.[1])).toEqual(realCost);
	});

	test('long shared prefixes do not make different passwords equivalent', async () => {
		const prefix = 'é'.repeat(48);

		const hash = await hashPassword(`${prefix}a`);

		expect(await verifyAccountPassword(`${prefix}b`, hash)).toBe(false);
		expect(await verifyAccountPassword(`${prefix}a`, hash)).toBe(true);
	});

	test('a stored hash is verified normally', async () => {
		const hash = await hashPassword('correct horse');

		expect(await verifyAccountPassword('correct horse', hash)).toBe(true);
		expect(await verifyAccountPassword('wrong', hash)).toBe(false);
	});

	test('password login for an unknown account spends a verification', async () => {
		const result = await authenticatePasswordAccount(
			null,
			'guess',
			undefined,
			mfaSecrets,
			async () => {},
		);

		expect(result).toEqual({ ok: false, error: 'invalid_credentials' });
		expect(verify).toHaveBeenCalledTimes(1);
	});

	test('Basic auth for unknown and inactive accounts spends a verification', async () => {
		expect(
			await basicGuardFor(null).resolve(basicRequest('nobody@example.test', 'guess')),
		).toBeNull();
		expect(verify).toHaveBeenCalledTimes(1);

		const inactive: AuthUserRecord = {
			auth_version: 0,
			id: 2,
			role: 'member',
			is_active: false,
			password: await hashPassword('secret'),
		};

		verify.mockClear();
		expect(
			await basicGuardFor(inactive).resolve(basicRequest('off@example.test', 'secret')),
		).toBeNull();
		expect(verify).toHaveBeenCalledTimes(1);
	});
});
