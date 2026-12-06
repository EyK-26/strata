import { afterEach, describe, expect, spyOn, test } from 'bun:test';

import { BasicAuthGuard } from '@getstrata/core/auth/basicAuthGuard';
import { hashPassword, verifyAccountPassword } from '@getstrata/core/auth/password';
import type { AuthUserRecord } from '@getstrata/core/contracts/authUserDirectory';
import { createMfaSecretCodec } from '@getstrata/core/crypto/mfaSecret';

import { authenticatePasswordAccount } from '../../../src/bootstrap/auth/accountWorkflows';

const mfaSecrets = createMfaSecretCodec(process.env);

const verify = spyOn(Bun.password, 'verify');

afterEach(() => {
	verify.mockClear();
});

function bcryptCost(hash: unknown): number {
	return Number(String(hash).split('$')[2]);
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
	test('a missing hash is still verified at the production bcrypt cost', async () => {
		const realCost = bcryptCost(await hashPassword('correct horse'));

		expect(await verifyAccountPassword('guess', null)).toBe(false);
		expect(await verifyAccountPassword('guess', undefined)).toBe(false);
		expect(verify).toHaveBeenCalledTimes(2);
		expect(bcryptCost(verify.mock.calls[0]?.[1])).toBe(realCost);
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
