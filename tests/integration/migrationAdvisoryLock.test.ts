import { expect, test } from 'bun:test';

import { runWithSqlDialect } from '@getstrata/core/database/dialect';
import { MIGRATION_LOCK_KEY } from '@getstrata/core/database/migrations/advisoryLock';
import {
	freshDatabase,
	getAppliedMigrations,
	migrateDatabase,
} from '@getstrata/core/database/migrations/runner';
import type { Migration, MigrationDatabase } from '@getstrata/core/database/migrations/types';
import { SQL } from 'bun';

import { postgresUrlOptions } from '../../src/core/database/postgresNative';

const databaseUrl = process.env.DATABASE_URL;

test('advisory-locked migrate and fresh run every migration while holding the Postgres migration lock', async () => {
	expect(databaseUrl).toBeDefined();

	if (!databaseUrl) {
		throw new Error('The real Postgres fixture is required.');
	}

	const schema = `migration_lock_${crypto.randomUUID().replaceAll('-', '')}`;

	// One pooled connection keeps this fixture's search_path fixed.
	const sql = new SQL({ ...postgresUrlOptions(databaseUrl), max: 1 });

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

	const observed: string[] = [];

	const migrations: Migration[] = [
		{
			name: '0001_create_ledger',
			async up(target) {
				observed.push(`up:${await holdsLock(target)}`);
				await target.unsafe('CREATE TABLE ledger (id integer PRIMARY KEY)');
			},
			async down(target) {
				observed.push(`down:${await holdsLock(target)}`);
				await target.unsafe('DROP TABLE ledger');
			},
		},
	];

	try {
		await sql.unsafe(`CREATE SCHEMA ${schema}`);
		await sql.unsafe(`SET search_path TO ${schema}`);

		await runWithSqlDialect('pgsql', async () => {
			const ran: string[] = [];

			expect(
				await migrateDatabase(db, migrations, {
					advisoryLock: true,
					onMigration: (name) => ran.push(name),
				}),
			).toBe(1);
			expect(observed).toEqual(['up:true']);
			expect(await holdsLock()).toBe(false);

			await db.unsafe('INSERT INTO ledger VALUES (1)');
			await freshDatabase(db, migrations, {
				advisoryLock: true,
				onMigration: (name) => ran.push(name),
			});
			expect(observed).toEqual(['up:true', 'down:true', 'up:true']);
			expect(await holdsLock()).toBe(false);
			expect(ran).toEqual(['0001_create_ledger', '0001_create_ledger', '0001_create_ledger']);
			expect(await db.unsafe('SELECT id FROM ledger')).toEqual([]);
			expect((await getAppliedMigrations(db)).map(({ name }) => name)).toEqual([
				'0001_create_ledger',
			]);
		});
	} finally {
		try {
			await sql.unsafe(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
		} finally {
			await sql.close();
		}
	}
});
