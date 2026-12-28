import { expect, test } from 'bun:test';

import { SQL } from 'bun';

import { persistConsumedRecoveryHash } from '#core/auth/passwordLogin';
import type { DatabaseSession } from '#core/database/session';

import { postgresUrlOptions } from '../../src/core/database/postgresNative';
import { createNativePersistenceApplication } from '../helpers/nativePersistenceApplication';

async function verify(database: DatabaseSession) {
	await database.execute({
		text: 'CREATE TABLE users(id INTEGER PRIMARY KEY,mfa_recovery_codes TEXT)',
		params: [],
	});
	const original = JSON.stringify(['used-hash', 'keep-hash']);

	await database.execute({
		text: `INSERT INTO users VALUES(1,$1),(2,$2)`,
		params: [original, original],
	});
	const claims = await Promise.allSettled(
		[1, 2].map(() => persistConsumedRecoveryHash(database, 1, original, 'used-hash')),
	);

	expect(claims.filter((claim) => claim.status === 'fulfilled')).toHaveLength(1);
	const denied = claims.find((claim) => claim.status === 'rejected');

	expect(denied?.status === 'rejected' ? denied.reason : null).toMatchObject({
		status: 422,
		code: 'mfa_invalid',
	});
	await expect(
		persistConsumedRecoveryHash(database, 1, original, 'used-hash'),
	).rejects.toMatchObject({ status: 422 });
	expect(
		await database.execute({
			text: 'SELECT id,mfa_recovery_codes FROM users ORDER BY id',
			params: [],
		}),
	).toEqual([
		{ id: 1, mfa_recovery_codes: JSON.stringify(['keep-hash']) },
		{ id: 2, mfa_recovery_codes: original },
	]);
	await expect(
		persistConsumedRecoveryHash(database, 1, original, 'keep-hash'),
	).rejects.toMatchObject({ status: 422 });
	await persistConsumedRecoveryHash(database, 1, JSON.stringify(['keep-hash']), 'keep-hash');
	expect(
		await database.execute({ text: 'SELECT mfa_recovery_codes FROM users WHERE id=1', params: [] }),
	).toEqual([{ mfa_recovery_codes: '[]' }]);
}

for (const driver of ['pgsql'] as const) {
	const source = process.env.MIGRATION_DATABASE_URL;

	test.skipIf(!source)(
		`${driver} recovery-code claim rejects concurrent and stale snapshots without touching another user`,
		async () => {
			if (!source) {
				throw new Error('Dedicated fixture required');
			}

			const name = `mfa_claim_${crypto.randomUUID().replaceAll('-', '')}`;

			const control = new SQL(postgresUrlOptions(source));

			let created = false;

			let close = async () => {};

			try {
				// Administrative DDL is a separate migration resource, never adopted as a runtime pool.
				await control.unsafe(`CREATE DATABASE ${name}`);
				created = true;
				const url = new URL(source);

				url.pathname = `/${name}`;
				const owner = await createNativePersistenceApplication({
					main: { url: url.href, max: 2 },
				});

				close = owner.close;
				await owner.run(verify);
			} finally {
				await close();

				if (created) {
					await control.unsafe(`DROP DATABASE ${name} WITH (FORCE)`);
				}

				await control.close();
			}
		},
	);
}
