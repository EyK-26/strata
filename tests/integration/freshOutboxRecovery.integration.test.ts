import { expect, test } from 'bun:test';

import { SQL } from 'bun';

import {
	freshDatabase,
	rollbackDatabase,
	runPendingMigrations,
} from '#core/database/migrations/runner';
import type { Migration, MigrationDatabase } from '#core/database/migrations/types';
import { Schema } from '#core/database/schema/schema';

import { postgresUrlOptions } from '../../src/core/database/postgresNative';
import { createOutboxMigration } from '../../src/core/events/outbox/migration';
import { withIsolatedPostgres } from '../helpers/isolatedPostgres';

async function fixture(run: (db: MigrationDatabase) => Promise<void>) {
	return withIsolatedPostgres(async (database) => {
		const db = new SQL(postgresUrlOptions(database.url));

		try {
			await run(db);
		} finally {
			await db.close();
		}
	}, 'b2_fresh_outbox');
}

const enabled = Boolean(process.env.MIGRATION_DATABASE_URL);

test.skipIf(!enabled)(
	'each unfinished outbox state protects rollback; fresh rebuilds the schema',
	async () => {
		await fixture(async (db) => {
			const outbox = createOutboxMigration('outbox');

			await runPendingMigrations(db, [outbox]);
			const bind = ['$1', '$2'];

			for (const state of ['pending', 'processing', 'failed', 'completed']) {
				await db.unsafe(
					`INSERT INTO strata_outbox_event (id,name,version,payload,created_at,publication_token) VALUES (${bind[0]},'fixture',1,'{}',0,${bind[1]})`,
					[state, state],
				);
				await db.unsafe(
					`INSERT INTO strata_outbox_delivery (event_id,listener_name,status,max_attempts,available_at) VALUES (${bind[0]},'fixture',${bind[1]},3,0)`,
					[state, state],
				);

				if (state !== 'completed') {
					await expect(rollbackDatabase(db, [outbox])).rejects.toThrow(
						'Cannot drop outbox tables while undelivered events remain.',
					);
					expect((await db.unsafe('SELECT id FROM strata_outbox_event')).length).toBe(1);
					expect((await db.unsafe('SELECT name FROM framework_migrations')).length).toBe(1);
					await freshDatabase(db, [outbox], { environment: { APP_ENV: 'test' } });
					expect(await db.unsafe('SELECT id FROM strata_outbox_event')).toEqual([]);
					expect(await db.unsafe('SELECT event_id FROM strata_outbox_delivery')).toEqual([]);
				} else {
					// Completed deliveries permit ordinary rollback, not just an empty table.
					expect(await rollbackDatabase(db, [outbox])).toBe(1);
					expect(await runPendingMigrations(db, [outbox])).toBe(1);
				}
			}

			await freshDatabase(db, [outbox], { environment: { APP_ENV: 'test' } });
			await freshDatabase(db, [outbox], { environment: { APP_ENV: 'test' } });
		});
	},
	30000,
);

test.skipIf(!enabled)(
	'a refused rollback preserves the schema and successful fresh rebuilds it',
	async () => {
		await fixture(async (db) => {
			let refused = true;

			const migrations: Migration[] = [
				createOutboxMigration('outbox'),
				{
					name: 'refusal',
					async up() {},
					async down() {
						if (refused) {
							throw new Error('Injected refusal');
						}
					},
				},
				{
					name: 'later',
					async up(connection) {
						await Schema.run(connection, (schema) => {
							schema.create('later_fixture', (table) => {
								table.id();
							});
						});
					},
					async down(connection) {
						await Schema.run(connection, (schema) => {
							schema.drop('later_fixture');
						});
					},
				},
			];

			await runPendingMigrations(db, migrations);
			await expect(rollbackDatabase(db, migrations)).rejects.toMatchObject({
				message:
					'Migration refusal failed during down. None of the 3 migrations in this transaction was rolled back.',
				cause: { message: 'Injected refusal' },
			});
			// The completed down of "later" was undone together with the refusal.
			expect(await db.unsafe('SELECT name FROM framework_migrations ORDER BY name')).toEqual([
				{ name: 'later' },
				{ name: 'outbox' },
				{ name: 'refusal' },
			]);
			expect(await db.unsafe('SELECT id FROM later_fixture')).toEqual([]);
			expect(await runPendingMigrations(db, migrations)).toBe(0);
			refused = false;
			await freshDatabase(db, migrations, { environment: { APP_ENV: 'test' } });
			expect((await db.unsafe('SELECT name FROM framework_migrations')).length).toBe(3);
			await freshDatabase(db, migrations, { environment: { APP_ENV: 'test' } });
		});
	},
	30000,
);
test.skipIf(!enabled)(
	'missing definitions retain data on rollback and fresh works after a branch change',
	async () => {
		await fixture(async (db) => {
			const definitions: Migration[] = [
				{
					name: 'known',
					async up() {},
					async down() {
						throw new Error('Must not execute known down');
					},
				},
				{
					name: 'missing',
					async up(connection) {
						await Schema.run(connection, (schema) => {
							schema.create('preserved_fixture', (table) => {
								table.integer('id');
							});
						});
						await connection.unsafe('INSERT INTO preserved_fixture (id) VALUES (7)');
					},
					async down(connection) {
						await connection.unsafe('DROP TABLE preserved_fixture');
					},
				},
			];

			await runPendingMigrations(db, definitions);
			await db.unsafe('INSERT INTO preserved_fixture (id) VALUES (8)');
			const history = await db.unsafe('SELECT name,batch FROM framework_migrations ORDER BY name');

			for (const supplied of [[], definitions.slice(0, 1)]) {
				await expect(rollbackDatabase(db, supplied)).rejects.toThrow(
					'missing applied migration definitions',
				);
				expect(
					await db.unsafe('SELECT name,batch FROM framework_migrations ORDER BY name'),
				).toEqual(history);
				expect(await db.unsafe('SELECT id FROM preserved_fixture ORDER BY id')).toEqual([
					{ id: 7 },
					{ id: 8 },
				]);
			}

			await freshDatabase(db, definitions.slice(0, 1), { environment: { APP_ENV: 'test' } });
			expect(await db.unsafe("SELECT to_regclass('public.preserved_fixture') AS relation")).toEqual(
				[{ relation: null }],
			);
			expect(await db.unsafe('SELECT name FROM framework_migrations')).toEqual([{ name: 'known' }]);
		});
	},
	30000,
);
