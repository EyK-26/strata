import { expect, test } from 'bun:test';

import { runWithSqlDialect } from '@getstrata/core/database/dialect';
import {
	freshDatabase,
	migrateDatabase,
	rollbackDatabase,
} from '@getstrata/core/database/migrations/runner';
import type { Migration, MigrationDatabase } from '@getstrata/core/database/migrations/types';
import { Schema } from '@getstrata/core/database/schema';
import { createOutboxMigration } from '@getstrata/core/events/outbox';
import { SQL } from 'bun';

import { postgresUrlOptions } from '../../src/core/database/postgresNative';
import { withIsolatedPostgres } from '../helpers/isolatedPostgres';

type Driver = 'pgsql';

async function fixture(driver: Driver, run: (db: MigrationDatabase) => Promise<void>) {
	return runWithSqlDialect(driver, () =>
		withIsolatedPostgres(async (database) => {
			const db = new SQL(postgresUrlOptions(database.url));

			try {
				await run(db);
			} finally {
				await db.close();
			}
		}, 'b2_fresh_outbox'),
	);
}

for (const driver of ['pgsql'] as const) {
	const enabled = Boolean(process.env.MIGRATION_DATABASE_URL);

	test.skipIf(!enabled)(
		`${driver}: each unfinished outbox state protects rollback/legacy reset; explicit fresh discards it`,
		async () => {
			await fixture(driver, async (db) => {
				const outbox = createOutboxMigration('outbox', driver);

				await migrateDatabase(db, [outbox]);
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
						await expect(rollbackDatabase(db, [outbox])).rejects.toMatchObject({
							message:
								'Migration outbox failed during down. Cannot drop outbox tables while undelivered events remain.',
							cause: { message: expect.stringContaining('undelivered') },
						});
						await expect(freshDatabase(db, [outbox])).rejects.toMatchObject({
							message:
								'Migration outbox failed during down. Cannot drop outbox tables while undelivered events remain.',
							cause: { message: expect.stringContaining('undelivered') },
						});
						expect((await db.unsafe('SELECT id FROM strata_outbox_event')).length).toBe(1);
						expect((await db.unsafe('SELECT name FROM framework_migrations')).length).toBe(1);
						await freshDatabase(db, [outbox], { destructive: true });
						expect(await db.unsafe('SELECT id FROM strata_outbox_event')).toEqual([]);
						expect(await db.unsafe('SELECT event_id FROM strata_outbox_delivery')).toEqual([]);
					} else {
						// Completed deliveries permit ordinary rollback, not just an empty table.
						expect(await rollbackDatabase(db, [outbox])).toBe(1);
						expect(await migrateDatabase(db, [outbox])).toBe(1);
					}
				}

				await freshDatabase(db, [outbox], { destructive: true });
				await freshDatabase(db, [outbox], { destructive: true });
			});
		},
		30000,
	);

	test.skipIf(!enabled)(
		`${driver}: a refused fresh reset undoes none of its downs, so schema and history stay whole`,
		async () => {
			await fixture(driver, async (db) => {
				let refused = true;

				const migrations: Migration[] = [
					createOutboxMigration('outbox', driver),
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
							await Schema.run(connection, driver, (schema) => {
								schema.create('later_fixture', (table) => {
									table.id();
								});
							});
						},
						async down(connection) {
							await Schema.run(connection, driver, (schema) => {
								schema.drop('later_fixture');
							});
						},
					},
				];

				await migrateDatabase(db, migrations);
				await expect(freshDatabase(db, migrations, { destructive: true })).rejects.toMatchObject({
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
				expect(await migrateDatabase(db, migrations)).toBe(0);
				refused = false;
				await freshDatabase(db, migrations, { destructive: true });
				expect((await db.unsafe('SELECT name FROM framework_migrations')).length).toBe(3);
				await freshDatabase(db, migrations, { destructive: true });
			});
		},
		30000,
	);
	test.skipIf(!enabled)(
		`${driver}: missing definitions retain physical schema, data and history before reset or rollback`,
		async () => {
			await fixture(driver, async (db) => {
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
							await Schema.run(connection, driver, (schema) => {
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

				await migrateDatabase(db, definitions);
				await db.unsafe('INSERT INTO preserved_fixture (id) VALUES (8)');
				const history = await db.unsafe(
					'SELECT name,batch FROM framework_migrations ORDER BY name',
				);

				for (const supplied of [[], definitions.slice(0, 1)]) {
					for (const destructive of [false, true]) {
						await expect(freshDatabase(db, supplied, { destructive })).rejects.toThrow(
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

				// Complete definitions restore normal reset behavior and intentional data discard.
				definitions[0] = { name: 'known', async up() {}, async down() {} };
				await freshDatabase(db, definitions, { destructive: true });
				expect(await db.unsafe('SELECT id FROM preserved_fixture ORDER BY id')).toEqual([
					{ id: 7 },
				]);
				expect((await db.unsafe('SELECT name FROM framework_migrations')).length).toBe(2);
			});
		},
		30000,
	);
}
