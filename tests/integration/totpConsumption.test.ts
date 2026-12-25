import { expect, test } from 'bun:test';

import { authenticatePasswordAccount } from '@getstrata/bootstrap/auth/accountWorkflows';
import { BasicAuthGuard } from '@getstrata/core/auth/basicAuthGuard';
import { hashPassword } from '@getstrata/core/auth/password';
import { persistAcceptedTotpStep } from '@getstrata/core/auth/passwordLogin';
import { createMfaSecretCodec } from '@getstrata/core/crypto/mfaSecret';
import { UnprocessableEntityError } from '@getstrata/core/errors/http';
import { generateTotp } from '@getstrata/core/security/totp';

import { withBoundDatabase } from '../helpers/boundTableHarness';
import { encryptionKeyring } from '../helpers/encryptionKeyring';
import { UNOPENED_POSTGRES } from '../helpers/isolatedPostgres';

const mfaSecrets = createMfaSecretCodec({
	KMS_ENCRYPTION_KEYRING: encryptionKeyring(),
});

test('atomic TOTP persistence validates claims and requires exactly one accepted row', async () => {
	let rows: { id: number }[] = [{ id: 7 }];

	let writes = 0;

	await withBoundDatabase(
		{
			definition: { default: 'main', connections: { main: UNOPENED_POSTGRES } },
			connection: {
				async unsafe<T>(query: string, params?: readonly unknown[]) {
					writes++;
					expect(query).toContain('UPDATE "users" SET "mfa_last_totp_step" = $1');
					expect(query).toContain('"mfa_secret" = $3 AND "mfa_enabled" = TRUE');
					expect(query).toContain('("mfa_last_totp_step" IS NULL OR "mfa_last_totp_step" < $1)');
					expect(params).toEqual([123, 7, 'protected-secret']);

					return rows as T[];
				},
			},
		},
		async (database) => {
			await persistAcceptedTotpStep(database, 7, null, undefined);
			for (const secret of [undefined, null, '']) {
				await expect(persistAcceptedTotpStep(database, 7, secret, 123)).rejects.toMatchObject({
					status: 422,
					code: 'mfa_invalid',
				});
			}

			for (const step of [-1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
				await expect(
					persistAcceptedTotpStep(database, 7, 'protected-secret', step),
				).rejects.toMatchObject({ status: 422 });
			}

			expect(writes).toBe(0);
			await persistAcceptedTotpStep(database, 7, 'protected-secret', 123);
			for (const unexpected of [[], [{ id: 7 }, { id: 7 }]]) {
				rows = unexpected;
				await expect(
					persistAcceptedTotpStep(database, 7, 'protected-secret', 123),
				).rejects.toMatchObject({ status: 422 });
			}

			expect(writes).toBe(3);
		},
	);
});

test('password workflows await TOTP persistence and preserve failures', async () => {
	const secret = 'JBSWY3DPEHPK3PXP';

	const user = {
		password: await hashPassword('fixture-password'),
		is_active: true,
		auth_version: 0,
		mfa_enabled: true,
		mfa_secret: mfaSecrets.protectMfaSecret(secret),
	};

	const secrets = mfaSecrets;

	const step = Math.floor(Date.now() / 30_000);

	const code = generateTotp(secret, step);

	const order: string[] = [];

	const recovery = async () => {
		order.push('recovery');
	};

	await expect(
		authenticatePasswordAccount(user, 'fixture-password', code, secrets, recovery),
	).rejects.toThrow('TOTP authentication requires atomic step persistence.');
	expect(order).toEqual([]);
	const failure = new Error('unavailable');

	await expect(
		authenticatePasswordAccount(user, 'fixture-password', code, secrets, recovery, {
			persistTotp: async () => {
				throw failure;
			},
		}),
	).rejects.toBe(failure);
	expect(order).toEqual([]);
	const result = await authenticatePasswordAccount(
		user,
		'fixture-password',
		code,
		secrets,
		recovery,
		{
			persistTotp: async (record, accepted) => {
				expect(record).toBe(user);
				expect(accepted).toBe(step);
				await Promise.resolve();
				order.push('totp');
			},
		},
	);

	expect(result).toEqual({ ok: true, consumedTotpStep: step, user });
	expect(order).toEqual(['totp', 'recovery']);
});

test('Basic paths await TOTP claims and retain persistence errors', async () => {
	const secret = 'JBSWY3DPEHPK3PXP';

	const password = await hashPassword('fixture-password');

	const step = Math.floor(Date.now() / 30_000);

	const request = new Request('http://fixture.test', {
		headers: {
			authorization: `Basic ${btoa('fixture:fixture-password')}`,
			'x-mfa-code': generateTotp(secret, step),
		},
	});

	const failure = new Error('database unavailable');

	for (const directPassword of [false, true]) {
		const record = {
			id: 7,
			role: 'member',
			is_active: true,
			auth_version: 0,
			mfa_enabled: true,
			mfa_secret: mfaSecrets.protectMfaSecret(secret),
			password: directPassword ? password : undefined,
		};

		const base = {
			mfaSecrets,
			accounts: { findByIdOrThrow: async () => record },
			credentials: {
				verifyCredentials: async () => ({ id: record.id, isActive: true, authVersion: 0 }),
			},
			...(directPassword ? { emailLookup: { findByEmail: async () => record } } : {}),
			persistRecovery: async () => {
				throw new Error('unexpected recovery');
			},
		};

		await expect(new BasicAuthGuard(base).resolve(request)).rejects.toThrow('persistTotp');
		for (const outcome of [
			false,
			true,
			new UnprocessableEntityError('Invalid code.', undefined, 'mfa_invalid'),
			failure,
			new UnprocessableEntityError('different'),
		]) {
			let calls = 0;

			const guard = new BasicAuthGuard({
				...base,
				persistTotp: async (account, accepted) => {
					expect(account).toBe(record);
					expect(accepted).toBe(step);
					calls++;
					await Promise.resolve();

					if (outcome instanceof Error) {
						throw outcome;
					}

					return outcome;
				},
			});

			if (outcome instanceof Error && Reflect.get(outcome, 'code') !== 'mfa_invalid') {
				await expect(guard.resolve(request)).rejects.toBe(outcome);
			} else {
				expect((await guard.resolve(request))?.id ?? null).toBe(outcome === true ? 7 : null);
			}

			expect(calls).toBe(1);
		}
	}
});
