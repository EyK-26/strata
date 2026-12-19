import { expect, test } from 'bun:test';

import { MIGRATION_LOCK_KEY } from '@getstrata/core/database/migrations/advisoryLock';
import {
	freshDatabase,
	getAppliedMigrations,
	migrateDatabase,
} from '@getstrata/core/database/migrations/runner';
import type { Migration, MigrationDatabase } from '@getstrata/core/database/migrations/types';
import { SQL } from 'bun';

import { postgresUrlOptions } from '../../src/core/database/postgresNative';
import { withIsolatedPostgres } from '../helpers/isolatedPostgres';

test('migrate and fresh run each up step while holding the PostgreSQL migration lock', async () => {
	await withIsolatedPostgres(async (database) => {
		const sql = new SQL({ ...postgresUrlOptions(database.url), max: 1 });

		const db: MigrationDatabase = {
			begin: (work) =>
				sql.begin(async (transaction) =>
					work({
						unsafe: async <T>(query: string, params: readonly unknown[] = []) =>
							[...(await transaction.unsafe(query, [...params]))] as T[],
					}),
				),
			unsafe: <T>(query: string, params: readonly unknown[] = []) =>
				sql.unsafe(query, [...params]) as Promise<T[]>,
		};

		const holdsLock = async (target: MigrationDatabase = db) => {
			const [row] = await target.unsafe<{ held: number }>(
				"SELECT count(*)::int AS held FROM pg_locks WHERE locktype = 'advisory' AND objid = $1 AND pid = pg_backend_pid() AND granted",
				[MIGRATION_LOCK_KEY],
			);

			return row?.held === 1;
		};

		const observed: boolean[] = [];

		const migrations: Migration[] = [
			{
				name: '0001_create_ledger',
				async up(target) {
					observed.push(await holdsLock(target));
					await target.unsafe('CREATE TABLE ledger (id integer PRIMARY KEY)');
				},
				async down() {
					throw new Error('Fresh must replace the owned schema without down migrations.');
				},
			},
		];

		try {
			const ran: string[] = [];

			expect(await migrateDatabase(db, migrations, { onMigration: (name) => ran.push(name) })).toBe(
				1,
			);
			expect(observed).toEqual([true]);
			expect(await holdsLock()).toBe(false);

			await db.unsafe('INSERT INTO ledger VALUES (1)');
			await db.unsafe(
				'CREATE SCHEMA preserved; CREATE TABLE preserved.witness (id integer); INSERT INTO preserved.witness VALUES (9)',
			);
			await freshDatabase(db, migrations, {
				environment: { APP_ENV: 'test' },
				onMigration: (name) => ran.push(name),
			});

			expect(observed).toEqual([true, true]);
			expect(await holdsLock()).toBe(false);
			expect(ran).toEqual(['0001_create_ledger', '0001_create_ledger']);
			expect(await db.unsafe('SELECT id FROM ledger')).toEqual([]);
			expect(await db.unsafe('SELECT id FROM preserved.witness')).toEqual([{ id: 9 }]);
			expect((await getAppliedMigrations(db)).map(({ name }) => name)).toEqual([
				'0001_create_ledger',
			]);
		} finally {
			await sql.close();
		}
	}, 'migration_lock');
});
