import { expect, test } from 'bun:test';

import { completePasswordLogin, persistAcceptedTotpStep } from '#core/auth/passwordLogin';
import { createMfaSecretCodec } from '#core/crypto/mfaSecret';
import { generateTotp } from '#core/security/totp';

import { createAccountSchemaMigration } from '../../src/bootstrap/auth/accountSchema';
import { encryptionKeyring } from '../helpers/encryptionKeyring';
import { isolatedConnection, withIsolatedPostgres } from '../helpers/isolatedPostgres';
import { createNativePersistenceApplication } from '../helpers/nativePersistenceApplication';

test('Postgres TOTP claims are atomic and bound to the exact secret', () =>
	withIsolatedPostgres(async (fixture) => {
		const owner = await createNativePersistenceApplication({
			main: isolatedConnection(fixture),
		});

		try {
			await owner.run(async (database) => {
				await createAccountSchemaMigration('0001_account_schema').up({
					async unsafe<T>(text: string): Promise<T[]> {
						return [...(await database.execute<T>({ text, params: [] }))];
					},
				});
				const secrets = createMfaSecretCodec({
					KMS_ENCRYPTION_KEYRING: encryptionKeyring('11'.repeat(32)),
				});

				const secret = 'JBSWY3DPEHPK3PXP';

				const stored = secrets.protectMfaSecret(secret);

				const step = Math.floor(Date.now() / 30_000);

				const record = { is_active: true, auth_version: 0, mfa_enabled: true, mfa_secret: stored };

				await database.execute({
					text: `INSERT INTO users(id,name,email,email_lookup,password,mfa_secret,mfa_enabled)
						VALUES(1,'one','one@example.com','one@example.com','hash',$1,TRUE),
							(2,'two','two@example.com','two@example.com','hash',$1,TRUE)`,
					params: [stored],
				});
				const proof = completePasswordLogin(
					record,
					{ mfaCode: generateTotp(secret, step) },
					secrets,
				);

				expect(proof).toEqual({ ok: true, consumedTotpStep: step });

				if (!proof.ok) {
					throw new Error('Expected valid proof');
				}

				const results = await Promise.allSettled(
					[1, 2].map(() => persistAcceptedTotpStep(database, 1, stored, proof.consumedTotpStep)),
				);

				expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
				const rejected = results.find((result) => result.status === 'rejected');

				expect(rejected?.status === 'rejected' ? rejected.reason : null).toMatchObject({
					status: 422,
					code: 'mfa_invalid',
				});
				await expect(persistAcceptedTotpStep(database, 1, stored, step)).rejects.toMatchObject({
					status: 422,
				});
				await expect(persistAcceptedTotpStep(database, 1, stored, step - 1)).rejects.toMatchObject({
					status: 422,
				});
				await persistAcceptedTotpStep(database, 1, stored, step + 1);
				expect(
					await database.execute({
						text: 'SELECT id,mfa_last_totp_step::text AS step FROM users ORDER BY id',
						params: [],
					}),
				).toEqual([
					{ id: 1, step: String(step + 1) },
					{ id: 2, step: null },
				]);
				// Without a step nothing is written; without a secret or with a step no clock gives, nothing is accepted.
				await persistAcceptedTotpStep(database, 1, null, undefined);
				for (const [held, claimed] of [
					...[undefined, null, ''].map((none) => [none, step + 2] as const),
					...[-1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1].map(
						(claim) => [stored, claim] as const,
					),
				]) {
					await expect(persistAcceptedTotpStep(database, 1, held, claimed)).rejects.toMatchObject({
						status: 422,
						code: 'mfa_invalid',
					});
				}

				const rotated = secrets.protectMfaSecret('GEZDGNBVGY3TQOJQ');

				await database.execute({
					text: 'UPDATE users SET mfa_secret=$1,mfa_last_totp_step=$2 WHERE id=1',
					params: [rotated, step - 1],
				});
				await expect(persistAcceptedTotpStep(database, 1, stored, step + 2)).rejects.toMatchObject({
					status: 422,
				});
				await persistAcceptedTotpStep(database, 1, rotated, step);
				await database.execute({
					text: 'UPDATE users SET mfa_enabled=FALSE WHERE id=1',
					params: [],
				});
				await expect(persistAcceptedTotpStep(database, 1, rotated, step + 1)).rejects.toMatchObject(
					{
						status: 422,
					},
				);
				await expect(persistAcceptedTotpStep(database, 3, rotated, step + 1)).rejects.toMatchObject(
					{
						status: 422,
					},
				);
			});
		} finally {
			await owner.close();
		}
	}, 'totp_consumption'));
