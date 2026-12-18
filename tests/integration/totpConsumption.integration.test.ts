import { expect, test } from 'bun:test';

import { completePasswordLogin, persistAcceptedTotpStep } from '@getstrata/core/auth/passwordLogin';
import { createMfaSecretCodec } from '@getstrata/core/crypto/mfaSecret';
import { generateTotp } from '@getstrata/core/security/totp';

import migration from '../../src/db/migrations/0040_add_user_mfa_totp_step';
import { encryptionKeyring } from '../helpers/encryptionKeyring';
import { isolatedConnection, withIsolatedPostgres } from '../helpers/isolatedPostgres';
import { createNativePersistenceApplication } from '../helpers/nativePersistenceApplication';

test('Postgres TOTP claims are atomic and bound to the exact secret', () =>
	withIsolatedPostgres(async (fixture) => {
		const owner = await createNativePersistenceApplication({
			default: 'main',
			connections: { main: isolatedConnection(fixture) },
		});

		try {
			await owner.run(async (database) => {
				await database.execute({
					text: 'CREATE TABLE users(id INTEGER PRIMARY KEY,mfa_secret TEXT,mfa_enabled BOOLEAN)',
					params: [],
				});
				const migrationDatabase = {
					async unsafe<T>(text: string, params: readonly unknown[] = []): Promise<T[]> {
						return [...(await database.execute<T>({ text, params }))];
					},
				};

				await migration.up(migrationDatabase);
				const secrets = createMfaSecretCodec({
					KMS_ENCRYPTION_KEYRING: encryptionKeyring('11'.repeat(32)),
				});

				const secret = 'JBSWY3DPEHPK3PXP';

				const stored = secrets.protectMfaSecret(secret);

				const step = Math.floor(Date.now() / 30_000);

				const record = { is_active: true, auth_version: 0, mfa_enabled: true, mfa_secret: stored };

				await database.execute({
					text: 'INSERT INTO users(id,mfa_secret,mfa_enabled) VALUES(1,$1,TRUE),(2,$1,TRUE)',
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
					message: 'mfa_invalid',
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
				await migration.down(migrationDatabase);
				expect(
					await database.execute({
						text: "SELECT column_name FROM information_schema.columns WHERE table_name='users' AND column_name='mfa_last_totp_step'",
						params: [],
					}),
				).toEqual([]);
			});
		} finally {
			await owner.close();
		}
	}, 'totp_consumption'));
