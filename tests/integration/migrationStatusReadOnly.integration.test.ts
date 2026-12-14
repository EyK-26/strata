import { expect, test } from 'bun:test';

import { runWithSqlDialect } from '@getstrata/core/database/dialect';
import { getMigrationStatus, migrateDatabase } from '@getstrata/core/database/migrations/runner';
import type { Migration } from '@getstrata/core/database/migrations/types';
import { SQL } from 'bun';

import { postgresUrlOptions } from '../../src/core/database/postgresNative';
import { withIsolatedPostgres } from '../helpers/isolatedPostgres';

test('migration status reports missing history without creating it', async () => {
	return withIsolatedPostgres(
		(database) =>
			runWithSqlDialect('pgsql', async () => {
				const db = new SQL({ ...postgresUrlOptions(database.url), max: 1 });

				try {
					await expect(getMigrationStatus(db, [])).rejects.toThrow(/framework_migrations/);
					expect(
						Array.from(
							await db.unsafe("SELECT to_regclass('framework_migrations')::text AS history"),
						),
					).toEqual([{ history: null }]);
				} finally {
					await db.close();
				}
			}),
		'b2_migr_status',
	);
});
test('migration status reads existing history under read-only admission', async () => {
	return withIsolatedPostgres(
		(database) =>
			runWithSqlDialect('pgsql', async () => {
				const db = new SQL({ ...postgresUrlOptions(database.url), max: 1 });

				let calls = 0;

				const first: Migration = {
					name: '001_existing',
					async up() {
						calls++;
					},
					async down() {
						throw new Error('Status must not roll back');
					},
				};

				const pending: Migration = {
					name: '002_pending',
					async up() {
						throw new Error('Status must not migrate');
					},
					async down() {
						throw new Error('Status must not roll back');
					},
				};

				try {
					expect(await migrateDatabase(db, [first])).toBe(1);
					// The single pooled connection stays read-only: any write by the status read would fail.
					await db.unsafe('SET default_transaction_read_only = on');
					expect(await getMigrationStatus(db, [first, pending])).toEqual([
						{ name: first.name, status: 'up', batch: 1 },
						{ name: pending.name, status: 'pending', batch: null },
					]);
					expect(calls).toBe(1);
				} finally {
					await db.close();
				}
			}),
		'b2_migr_status',
	);
});
