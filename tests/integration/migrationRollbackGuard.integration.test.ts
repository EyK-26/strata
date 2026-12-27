import { expect, test } from 'bun:test';

import { SQL } from 'bun';

import {
	freshDatabase,
	rollbackDatabase,
	runPendingMigrations,
	whileTablesEmptySql,
} from '#core/database/migrations/runner';
import type { Migration } from '#core/database/migrations/types';
import { Schema } from '#core/database/schema/schema';

import { postgresUrlOptions } from '../../src/core/database/postgresNative';
import { withIsolatedPostgres } from '../helpers/isolatedPostgres';

test('guarded application history survives rollback; a fresh reset reapplies', async () => {
	return withIsolatedPostgres(async (database) => {
		const db = new SQL({ ...postgresUrlOptions(database.url), max: 1 });

		const migration: Migration = {
			name: 'application_history',
			async up(connection) {
				await Schema.run(connection, (schema) => {
					schema.create('application_history', (table) => {
						table.id();
						table.text('note');
					});
				});
			},
			async down(connection) {
				await connection.unsafe(
					whileTablesEmptySql({
						tables: ['application_history'],
						message: 'Retain application audit history',
						statements: ['DROP TABLE application_history'],
					}),
				);
			},
		};

		try {
			await runPendingMigrations(db, [migration]);
			// Empty history still permits an ordinary rollback.
			await rollbackDatabase(db, [migration]);
			await runPendingMigrations(db, [migration]);
			await db.unsafe('INSERT INTO application_history (note) VALUES ($1)', ['Retained effect']);
			await expect(rollbackDatabase(db, [migration])).rejects.toMatchObject({
				message:
					'Migration application_history failed during down. PostgreSQL P0001: Retain application audit history',
			});
			expect(Array.from(await db.unsafe('SELECT note FROM application_history'))).toEqual([
				{ note: 'Retained effect' },
			]);
			expect((await db.unsafe('SELECT name FROM framework_migrations')).length).toBe(1);
			await freshDatabase(db, [migration], { environment: { APP_ENV: 'test' } });
			await freshDatabase(db, [migration], { environment: { APP_ENV: 'test' } });
			expect(Array.from(await db.unsafe('SELECT note FROM application_history'))).toEqual([]);
			expect((await db.unsafe('SELECT name FROM framework_migrations')).length).toBe(1);
		} finally {
			await db.close();
		}
	}, 'b2_migr_guard');
});

test('a guard that refuses late in a batch leaves every earlier down undone', async () => {
	return withIsolatedPostgres(async (database) => {
		const db = new SQL({ ...postgresUrlOptions(database.url), max: 1 });

		const table = (name: string, options: Partial<Migration> = {}): Migration => ({
			name,
			async up(connection) {
				await connection.unsafe(`CREATE TABLE ${name} (id integer)`);
			},
			async down(connection) {
				await connection.unsafe(`DROP TABLE ${name}`);
			},
			...options,
		});

		// The starter's account-state migration refuses every ordinary rollback.
		const refusing = table('t2_account_state', {
			async down(connection) {
				await connection.unsafe(
					"DO $$ BEGIN RAISE EXCEPTION 'Removing account state requires an explicit procedure.'; END $$",
				);
			},
		});

		const tables = async () =>
			(
				await db.unsafe<{ name: string }[]>(
					"SELECT tablename AS name FROM pg_tables WHERE tablename LIKE 't%' ORDER BY 1",
				)
			).map((row) => row.name);

		const history = async () =>
			(
				await db.unsafe<{ name: string }[]>('SELECT name FROM framework_migrations ORDER BY name')
			).map((row) => row.name);

		try {
			const batch = [table('t1_base'), refusing, table('t3_later'), table('t4_model')];

			await runPendingMigrations(db, batch);
			const rolledBack: string[] = [];

			await expect(
				rollbackDatabase(db, batch, { onRolledBack: (name) => rolledBack.push(name) }),
			).rejects.toMatchObject({
				message:
					'Migration t2_account_state failed during down. PostgreSQL P0001: Removing account state requires an explicit procedure. None of the 4 migrations in this transaction was rolled back.',
			});
			expect(rolledBack).toEqual([]);
			expect(await tables()).toEqual(['t1_base', 't2_account_state', 't3_later', 't4_model']);
			expect(await history()).toEqual(['t1_base', 't2_account_state', 't3_later', 't4_model']);

			// A nontransactional migration commits on its own: only the steps after it are
			// undone together with the refusal.
			const separated = [
				table('t1_base'),
				refusing,
				table('t3_later', {
					transactional: false,
					async down(connection) {
						await connection.unsafe('DROP INDEX CONCURRENTLY IF EXISTS t3_missing');
						await connection.unsafe('DROP TABLE t3_later');
					},
				}),
				table('t4_model'),
			];

			await expect(
				rollbackDatabase(db, separated, { onRolledBack: (name) => rolledBack.push(name) }),
			).rejects.toMatchObject({
				message:
					'Migration t2_account_state failed during down. PostgreSQL P0001: Removing account state requires an explicit procedure. None of the 2 migrations in this transaction was rolled back.',
			});
			expect(rolledBack).toEqual(['t4_model', 't3_later']);
			expect(await tables()).toEqual(['t1_base', 't2_account_state']);
			expect(await history()).toEqual(['t1_base', 't2_account_state']);
		} finally {
			await db.close();
		}
	}, 'b2_migr_batch');
});
