import { expect, test } from 'bun:test';

import { getMigrationStatus, migrateDatabase } from '@getstrata/core/database/migrations/runner';
import type { Migration } from '@getstrata/core/database/migrations/types';
import { SQL } from 'bun';

import { postgresUrlOptions } from '../../src/core/database/postgresNative';
import { withIsolatedPostgres } from '../helpers/isolatedPostgres';

test('migration status reports missing history without creating it', async () => {
	return withIsolatedPostgres(async (database) => {
		const db = new SQL({ ...postgresUrlOptions(database.url), max: 1 });

		try {
			await expect(getMigrationStatus(db, [])).rejects.toThrow(/framework_migrations/);
			expect(
				Array.from(await db.unsafe("SELECT to_regclass('framework_migrations')::text AS history")),
			).toEqual([{ history: null }]);
		} finally {
			await db.close();
		}
	}, 'b2_migr_status');
});
test('migration status reads existing history under read-only admission', async () => {
	return withIsolatedPostgres(async (database) => {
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
	}, 'b2_migr_status');
});

test('pre-10 migration history is diagnosed before any schema change or migration', async () => {
	return withIsolatedPostgres(async (database) => {
		const db = new SQL({ ...postgresUrlOptions(database.url), max: 1 });

		let calls = 0;

		const pending: Migration = {
			name: '002_pending',
			async up() {
				calls++;
			},
			async down() {
				calls++;
			},
		};

		try {
			await db.unsafe(
				'CREATE TABLE framework_migrations (name TEXT PRIMARY KEY, batch INTEGER NOT NULL, run_on TIMESTAMPTZ NOT NULL DEFAULT now())',
			);
			await db.unsafe("INSERT INTO framework_migrations(name,batch) VALUES ('001_existing',1)");
			const before = Array.from(await db.unsafe('SELECT * FROM framework_migrations'));

			const diagnostic = /^Missing framework_migrations\.checksum.*10\.0\.0.*fresh.*UPGRADING/;

			await db.unsafe('SET default_transaction_read_only = on');
			await expect(getMigrationStatus(db, [pending])).rejects.toThrow(diagnostic);
			await db.unsafe('SET default_transaction_read_only = off');
			await expect(migrateDatabase(db, [pending])).rejects.toThrow(diagnostic);
			expect(calls).toBe(0);
			expect(Array.from(await db.unsafe('SELECT * FROM framework_migrations'))).toEqual(before);
			// Supported history with nullable checksums predates application_order.
			await db.unsafe('ALTER TABLE framework_migrations ADD COLUMN checksum TEXT');
			expect(await getMigrationStatus(db, [pending])).toContainEqual({
				name: pending.name,
				status: 'pending',
				batch: null,
			});
			expect(await migrateDatabase(db, [pending])).toBe(1);
			expect(calls).toBe(1);
		} finally {
			await db.close();
		}
	}, 'pre10_history');
});
