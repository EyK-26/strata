import { describe, expect, test } from 'bun:test';

import {
	completePasswordLogin,
	persistConsumedRecoveryHash,
} from '@getstrata/core/auth/passwordLogin';
import { resolveTokenPepper } from '@getstrata/core/auth/tokenHash';
import { createMfaSecretCodec } from '@getstrata/core/crypto/mfaSecret';
import type { DatabaseSession } from '@getstrata/core/database/session';
import { generateRecoveryCodes, hashRecoveryCode } from '@getstrata/core/security/recoveryCodes';
import { generateTotp, generateTotpSecret } from '@getstrata/core/security/totp';

import { withBoundDatabase } from '../helpers/boundRepositoryHarness';
import { encryptionKeyring } from '../helpers/encryptionKeyring';
import { UNOPENED_POSTGRES } from '../helpers/isolatedPostgres';

const mfaSecrets = createMfaSecretCodec({
	KMS_ENCRYPTION_KEYRING: encryptionKeyring(),
});

async function withSql<T>(
	connection: { unsafe: <R>(query: string, params?: readonly unknown[]) => Promise<R[]> },
	driver: 'pgsql',
	work: (database: DatabaseSession) => Promise<T>,
): Promise<T> {
	return withBoundDatabase(
		{
			definition: {
				default: 'main',
				connections: { main: UNOPENED_POSTGRES },
			},
			connection,
			driver,
		},
		(database) => work(database),
	);
}

describe('completePasswordLogin', () => {
	test('allows users without MFA', () => {
		expect(
			completePasswordLogin(
				{ is_active: true, auth_version: 0, mfa_enabled: false },
				{},
				mfaSecrets,
				resolveTokenPepper(process.env),
			),
		).toEqual({ ok: true });
	});

	test('requires an MFA code when enabled', () => {
		expect(
			completePasswordLogin(
				{
					is_active: true,
					auth_version: 0,
					mfa_enabled: true,
					mfa_secret: mfaSecrets.protectMfaSecret(generateTotpSecret()),
				},
				{},
				mfaSecrets,
				resolveTokenPepper(process.env),
			),
		).toEqual({
			ok: false,
			error: 'mfa_required',
		});
	});

	test('accepts a valid TOTP code', () => {
		const secret = generateTotpSecret();

		const step = Math.floor(Date.now() / 30_000);

		const code = generateTotp(secret, step);

		expect(
			completePasswordLogin(
				{
					is_active: true,
					auth_version: 0,
					mfa_enabled: true,
					mfa_secret: mfaSecrets.protectMfaSecret(secret),
				},
				{ mfaCode: code },
				mfaSecrets,
				resolveTokenPepper(process.env),
			),
		).toEqual({ ok: true, consumedTotpStep: step });
	});

	test('accepts a recovery code and reports the consumed hash', () => {
		const [code] = generateRecoveryCodes(1);

		const hash = hashRecoveryCode(String(code), resolveTokenPepper(process.env));

		const result = completePasswordLogin(
			{
				is_active: true,
				auth_version: 0,
				mfa_enabled: true,
				mfa_secret: mfaSecrets.protectMfaSecret(generateTotpSecret()),
				mfa_recovery_codes: JSON.stringify([hash]),
			},
			{ mfaCode: code },
			mfaSecrets,
			resolveTokenPepper(process.env),
		);

		expect(result).toEqual({ ok: true, consumedRecoveryHash: hash });
	});

	test('rejects an invalid MFA code', () => {
		expect(
			completePasswordLogin(
				{
					is_active: true,
					auth_version: 0,
					mfa_enabled: true,
					mfa_secret: mfaSecrets.protectMfaSecret(generateTotpSecret()),
					mfa_recovery_codes: 'not-json',
				},
				{ mfaCode: 'invalid' },
				mfaSecrets,
				resolveTokenPepper(process.env),
			),
		).toEqual({ ok: false, error: 'mfa_invalid' });
		expect(
			completePasswordLogin(
				{
					is_active: true,
					auth_version: 0,
					mfa_enabled: true,
					mfa_secret: mfaSecrets.protectMfaSecret(generateTotpSecret()),
					mfa_recovery_codes: '[]',
				},
				{ mfaCode: 'invalid' },
				mfaSecrets,
				resolveTokenPepper(process.env),
			),
		).toEqual({ ok: false, error: 'mfa_invalid' });
		expect(
			completePasswordLogin(
				{
					is_active: true,
					auth_version: 0,
					mfa_enabled: true,
					mfa_secret: mfaSecrets.protectMfaSecret(generateTotpSecret()),
					mfa_recovery_codes: '[1,2]',
				},
				{ mfaCode: 'invalid' },
				mfaSecrets,
				resolveTokenPepper(process.env),
			),
		).toEqual({ ok: false, error: 'mfa_invalid' });
		expect(
			completePasswordLogin(
				{
					is_active: true,
					auth_version: 0,
					mfa_enabled: true,
					mfa_secret: mfaSecrets.protectMfaSecret(generateTotpSecret()),
					mfa_recovery_codes: '',
				},
				{ mfaCode: 'invalid' },
				mfaSecrets,
				resolveTokenPepper(process.env),
			),
		).toEqual({ ok: false, error: 'mfa_invalid' });
	});

	test('persistConsumedRecoveryHash is a no-op without a consumed hash', async () => {
		const sql = {
			unsafe: async () => {
				throw new Error('should not write');
			},
		};

		await withSql(sql, 'pgsql', (database) =>
			persistConsumedRecoveryHash(database, 1, '[]', undefined),
		);
	});

	test('persistConsumedRecoveryHash removes the consumed hash', async () => {
		const keep = hashRecoveryCode('keep-code', resolveTokenPepper(process.env));

		const used = hashRecoveryCode('used-code', resolveTokenPepper(process.env));

		let stored = '';

		const sql = {
			async unsafe<T>(_query: string, params: readonly unknown[] = []) {
				stored = String(params[0]);

				return [{ id: 4 }] as T[];
			},
		};

		await withSql(sql, 'pgsql', (database) =>
			persistConsumedRecoveryHash(database, 4, JSON.stringify([keep, used]), used),
		);
		expect(JSON.parse(stored)).toEqual([keep]);
	});
	test('recovery persistence rejects malformed or stale claims without accepting an unchecked write', async () => {
		const sql = {
			unsafe: async () => {
				throw new Error('must not query');
			},
		};

		for (const raw of [null, undefined, '[]', 'invalid', '[1]']) {
			await expect(
				withSql(sql, 'pgsql', (database) => persistConsumedRecoveryHash(database, 1, raw, 'used')),
			).rejects.toMatchObject({
				status: 422,
				message: 'mfa_invalid',
			});
		}

		for (const rows of [[], [{ id: 1 }, { id: 1 }]]) {
			const unexpected = { unsafe: async <T>() => rows as T[] };

			await withSql(unexpected, 'pgsql', async (database) => {
				await expect(
					persistConsumedRecoveryHash(database, 1, '["used"]', 'used'),
				).rejects.toMatchObject({ status: 422 });
			});
		}

		await withSql({ unsafe: async <T>() => [{ id: 1 }] as T[] }, 'pgsql', (database) =>
			persistConsumedRecoveryHash(database, 1, '["used"]', 'used'),
		);
		await expect(
			withSql(
				{
					unsafe: async () => {
						throw new Error('database unavailable');
					},
				},
				'pgsql',
				(database) => persistConsumedRecoveryHash(database, 1, '["used"]', 'used'),
			),
		).rejects.toMatchObject({
			code: 'DATABASE_OPERATION_FAILED',
			cause: { message: 'database unavailable' },
		});
	});
});

test('non-array recovery-code JSON cannot authorize an MFA login', () => {
	for (const input of ['null', '{}', '"not-a-list"']) {
		expect(
			completePasswordLogin(
				{
					is_active: true,
					auth_version: 0,
					mfa_enabled: true,
					mfa_secret: mfaSecrets.protectMfaSecret(generateTotpSecret()),
					mfa_recovery_codes: input,
				},
				{ mfaCode: 'invalid' },
				mfaSecrets,
				resolveTokenPepper(process.env),
			),
		).toEqual({ ok: false, error: 'mfa_invalid' });
	}
});
