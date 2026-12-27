import { expect, test } from 'bun:test';

import { SQL } from 'bun';

import { MIGRATION_LOCK_KEY } from '#core/database/migrations/advisoryLock';
import { defineMigration } from '#core/database/migrations/declaration';
import {
	ensureMigrationsTable,
	freshDatabase,
	getMigrationStatus,
	rollbackDatabase,
	runPendingMigrations,
} from '#core/database/migrations/runner';
import type { Migration, MigrationDatabase } from '#core/database/migrations/types';
import type { SchemaBuilder } from '#core/database/schema/schema';

import { postgresUrlOptions } from '../../src/core/database/postgresNative';
import { bounded, deferred } from '../fixtures/applicationOwnershipSupport';
import { withIsolatedPostgres } from '../helpers/isolatedPostgres';

function postgres(work: (db: SQL, url: string) => Promise<void>) {
	return withIsolatedPostgres(async (database) => {
		const db = new SQL({ ...postgresUrlOptions(database.url), max: 1 });

		try {
			await work(db, database.url);
		} finally {
			await db.close();
		}
	}, 'migration_execution');
}

test('migration failure rolls back only its own schema, writes and history and retains a safe named cause', () =>
	postgres(async (db) => {
		const cause = new Error('private database detail sentinel');

		const base: Migration = {
			name: '001_base',
			async up(selected) {
				await selected.unsafe('CREATE TABLE base_rows(value INTEGER)');
			},
			async down(selected) {
				await selected.unsafe('DROP TABLE base_rows');
			},
		};

		const failing: Migration = {
			name: '002_failure',
			async up(selected) {
				await selected.unsafe('CREATE TABLE partial_schema(id INTEGER)');
				await selected.unsafe('INSERT INTO base_rows VALUES(1)');
				throw cause;
			},
			async down() {},
		};

		const error = await runPendingMigrations(db, [base, failing]).catch(
			(failure: unknown) => failure,
		);

		expect(error).toBeInstanceOf(Error);

		if (!(error instanceof Error)) {
			throw new Error('Expected migration failure.');
		}

		expect(error.message).toBe('Migration 002_failure failed during up.');
		expect(error.message).not.toContain('private database detail');
		expect(error.cause).toBe(cause);
		expect(await db.unsafe("SELECT to_regclass('partial_schema') AS name")).toEqual([
			{ name: null },
		]);
		expect(await db.unsafe('SELECT value FROM base_rows')).toEqual([]);
		expect(await db.unsafe('SELECT name FROM framework_migrations')).toEqual([{ name: base.name }]);
	}));

test('a failed history admission rolls back a successful migration body', () =>
	postgres(async (db) => {
		await ensureMigrationsTable(db);
		const migration: Migration = {
			name: 'history_collision',
			async up(selected) {
				await selected.unsafe('CREATE TABLE admission_effect(id INTEGER)');
				await selected.unsafe('INSERT INTO framework_migrations(name, batch) VALUES($1, 1)', [
					'history_collision',
				]);
			},
			async down() {},
		};

		await expect(runPendingMigrations(db, [migration])).rejects.toMatchObject({
			message: 'Migration history_collision failed during up.',
			cause: { message: 'Migration history_collision was applied but not recorded.' },
		});
		expect(await db.unsafe("SELECT to_regclass('admission_effect') AS name")).toEqual([
			{ name: null },
		]);
		expect(await db.unsafe('SELECT name FROM framework_migrations')).toEqual([]);
	}));

test('rollback rolls back a failed down together with its history deletion', () =>
	postgres(async (db) => {
		const cause = new Error('down refused');

		const migration: Migration = {
			name: 'protected_down',
			async up(selected) {
				await selected.unsafe('CREATE TABLE retained_rows(value INTEGER)');
				await selected.unsafe('INSERT INTO retained_rows VALUES(7)');
			},
			async down(selected) {
				await selected.unsafe('DROP TABLE retained_rows');
				throw cause;
			},
		};

		await runPendingMigrations(db, [migration]);
		await expect(rollbackDatabase(db, [migration])).rejects.toMatchObject({
			message: 'Migration protected_down failed during down.',
			cause,
		});
		expect(await db.unsafe('SELECT value FROM retained_rows')).toEqual([{ value: 7 }]);
		expect(await db.unsafe('SELECT name FROM framework_migrations')).toEqual([
			{ name: migration.name },
		]);
	}));

test('fresh preserves the original schema and history when transactional reapplication fails', () =>
	postgres(async (db) => {
		const cause = new Error('up refused during reapplication');

		const migration: Migration = {
			name: 'fresh_reapplication',
			async up(selected) {
				await selected.unsafe('CREATE TABLE retained_rows(value INTEGER)');
				await selected.unsafe('INSERT INTO retained_rows VALUES(7)');
			},
			async down() {
				throw new Error('Fresh must never invoke down');
			},
		};

		await runPendingMigrations(db, [migration]);
		const reapplication: Migration = {
			...migration,
			async up(selected) {
				await selected.unsafe('CREATE TABLE replacement_rows(value INTEGER)');
				throw cause;
			},
		};

		const environment = { APP_ENV: 'test' };

		await expect(freshDatabase(db, [reapplication], { environment })).rejects.toBe(cause);
		expect(await db.unsafe("SELECT to_regclass('replacement_rows') AS name")).toEqual([
			{ name: null },
		]);
		expect(await db.unsafe('SELECT value FROM retained_rows')).toEqual([{ value: 7 }]);
		expect(await db.unsafe('SELECT name, batch FROM framework_migrations')).toEqual([
			{ name: migration.name, batch: 1 },
		]);

		await db.unsafe('INSERT INTO retained_rows VALUES(8)');
		await freshDatabase(db, [migration], { environment });
		expect(await db.unsafe('SELECT value FROM retained_rows')).toEqual([{ value: 7 }]);
		expect(await db.unsafe('SELECT name, batch FROM framework_migrations')).toEqual([
			{ name: migration.name, batch: 1 },
		]);
	}));

for (const transactional of [true, false]) {
	for (const direction of ['up', 'down'] as const) {
		test(`concurrent ${transactional ? 'transactional' : 'nontransactional'} ${direction} runners recheck history after the lock`, () =>
			postgres(async (first, url) => {
				const second = new SQL({ ...postgresUrlOptions(url), max: 1 });

				const oracle = new SQL({ ...postgresUrlOptions(url), max: 1 });

				const entered = deferred();

				const release = deferred();

				let calls = 0;

				const migration: Migration = {
					name: 'concurrent_once',
					transactional,
					async up(selected) {
						if (direction === 'up') {
							calls++;
							entered.resolve();
							await release.promise;
						}

						await selected.unsafe('CREATE TABLE once_only(id INTEGER)');
					},
					async down(selected) {
						if (direction === 'down') {
							calls++;
							entered.resolve();
							await release.promise;
						}

						await selected.unsafe('DROP TABLE once_only');
					},
				};

				const [backend] = await second.unsafe('SELECT pg_backend_pid() AS pid');

				if (direction === 'down') {
					await runPendingMigrations(first, [migration]);
				}

				const run = (db: SQL) =>
					direction === 'up'
						? runPendingMigrations(db, [migration])
						: rollbackDatabase(db, [migration]);

				const a = run(first);

				void a.catch(() => {});
				let b: Promise<number> | undefined;

				try {
					await bounded(entered.promise);
					b = run(second);
					void b.catch(() => {});
					const waiting = async () => {
						while (calls < 2) {
							const [row] = await oracle.unsafe(
								"SELECT EXISTS(SELECT FROM pg_locks WHERE locktype='advisory' AND pid=$1 AND objid=$2 AND NOT granted) AS waiting",
								[backend?.pid, MIGRATION_LOCK_KEY],
							);

							if (row?.waiting) {
								return true;
							}

							await Bun.sleep(5);
						}

						return false;
					};

					expect(await bounded(waiting(), 'second migration lock')).toBe(true);
					expect(calls).toBe(1);
					release.resolve();
					expect(await Promise.all([a, b])).toEqual([1, 0]);
					expect(calls).toBe(1);
					expect(await oracle.unsafe('SELECT name FROM framework_migrations')).toEqual(
						direction === 'up' ? [{ name: migration.name }] : [],
					);
				} finally {
					release.resolve();
					await Promise.allSettled([a, ...(b ? [b] : [])]);
					await second.close();
					await oracle.close();
				}
			}));
	}
}

test('nontransactional declarations permit concurrent index creation and removal in both directions', () =>
	postgres(async (db) => {
		await db.unsafe('CREATE TABLE indexed_rows(id INTEGER)');
		const migration = defineMigration({
			name: 'concurrent_index',
			transactional: false,
			async up(_schema, selected) {
				await selected.unsafe('CREATE INDEX CONCURRENTLY indexed_rows_id ON indexed_rows(id)');
			},
			async down(_schema, selected) {
				await selected.unsafe('DROP INDEX CONCURRENTLY indexed_rows_id');
			},
		});

		expect(Object.isFrozen(migration)).toBe(true);
		expect(await runPendingMigrations(db, [migration])).toBe(1);
		expect(await rollbackDatabase(db, [migration])).toBe(1);
		expect(await db.unsafe("SELECT to_regclass('indexed_rows_id') AS name")).toEqual([
			{ name: null },
		]);
	}));

test('a nontransactional migration keeps what it did before it failed, and is not recorded', () =>
	postgres(async (db) => {
		const things = (schema: SchemaBuilder) => {
			schema.create('things', (table) => {
				table.id();
				table.text('name');
			});
			schema.raw("INSERT INTO things (name) VALUES ('same'), ('same')");
		};

		const index = 'CREATE UNIQUE INDEX CONCURRENTLY things_name ON things (name)';

		const mixed = defineMigration({
			name: '001_things',
			transactional: false,
			up(schema) {
				things(schema);
				schema.raw(index);
			},
			down() {},
		});

		const attempt = (migrations: Migration[]) =>
			runPendingMigrations(db, migrations).catch(({ cause }: Error) => cause);

		expect(await attempt([mixed])).toMatchObject({ errno: '23505' });
		expect(await attempt([mixed])).toMatchObject({
			errno: '42P07',
			message: 'relation "things" already exists',
		});
		expect(await db.unsafe('SELECT name FROM framework_migrations')).toEqual([]);

		// Alone in its migration, only the invalid index is left to drop.
		await db.unsafe('DROP TABLE things');
		const apart = [
			defineMigration({ name: '001_things', up: things, down() {} }),
			defineMigration({
				name: '002_things_name',
				transactional: false,
				up: (schema) => void schema.raw(index),
				down() {},
			}),
		];

		expect(await attempt(apart)).toMatchObject({ errno: '23505' });
		expect(await attempt(apart)).toMatchObject({
			errno: '42P07',
			message: 'relation "things_name" already exists',
		});
		await db.unsafe('DROP INDEX things_name');
		await db.unsafe('DELETE FROM things WHERE id = 2');
		expect(await attempt(apart)).toBe(1);
	}));

test('concurrent index DDL without the opt-out is rejected and leaves history pending', () =>
	postgres(async (db) => {
		await ensureMigrationsTable(db);
		await db.unsafe('CREATE TABLE indexed_rows(id INTEGER)');
		const migration: Migration = {
			name: 'needs_opt_out',
			async up(selected) {
				await selected.unsafe('CREATE INDEX CONCURRENTLY indexed_rows_id ON indexed_rows(id)');
			},
			async down() {},
		};

		await expect(runPendingMigrations(db, [migration])).rejects.toMatchObject({
			message:
				'Migration needs_opt_out failed during up. PostgreSQL 25001: CREATE INDEX CONCURRENTLY cannot run inside a transaction block',
			cause: { errno: '25001' },
		});
		expect(await getMigrationStatus(db, [migration])).toEqual([
			{ name: migration.name, status: 'pending', batch: null },
		]);
	}));

test('a declared migration runs through the runner and by itself', () =>
	postgres(async (db) => {
		const migration = defineMigration({
			name: 'declared_table',
			up(schema) {
				schema.create('declared_table', (table) => {
					table.id();
				});
			},
			down(schema) {
				schema.drop('declared_table');
			},
		});

		expect(await runPendingMigrations(db, [migration])).toBe(1);
		expect(await rollbackDatabase(db, [migration])).toBe(1);
		await migration.up(db);
		await migration.down(db);
	}));

test('read-only status includes applied migrations whose definitions are missing', () =>
	postgres(async (db) => {
		await ensureMigrationsTable(db);
		await db.unsafe('INSERT INTO framework_migrations(name, batch) VALUES($1, 2), ($2, 1)', [
			'missing',
			'known',
		]);
		await db.unsafe('SET default_transaction_read_only = on');
		const known: Migration = { name: 'known', async up() {}, async down() {} };

		const pending: Migration = { name: 'pending', async up() {}, async down() {} };

		expect(await getMigrationStatus(db, [known, pending])).toEqual([
			{ name: 'known', status: 'up', batch: 1 },
			{ name: 'pending', status: 'pending', batch: null },
			{ name: 'missing', status: 'missing', batch: 2 },
		]);
	}));

test('interleaved migration runs keep later dependencies in later batches', () =>
	postgres(async (first, url) => {
		const second = new SQL({ ...postgresUrlOptions(url), max: 1 });

		const firstCommitted = deferred();

		const secondCommitted = deferred();

		const resumeFirst = deferred();

		const resumeSecond = deferred();

		function pauseAfterCommit(
			sql: SQL,
			at: number,
			entered: ReturnType<typeof deferred<void>>,
			resume: ReturnType<typeof deferred<void>>,
		): MigrationDatabase {
			let commits = 0;

			return {
				unsafe: async <T>(text: string, params: readonly unknown[] = []) =>
					[...(await sql.unsafe(text, [...params]))] as T[],
				async begin(work) {
					await sql.begin(async (selected) => {
						await work(selected);
					});

					if (++commits === at) {
						entered.resolve();
						await resume.promise;
					}
				},
			};
		}

		const migrations: Migration[] = [
			{
				name: '001_parent',
				async up(db) {
					await db.unsafe('CREATE TABLE chain_one(id INTEGER PRIMARY KEY)');
				},
				async down(db) {
					await db.unsafe('DROP TABLE chain_one');
				},
			},
			{
				name: '002_child',
				async up(db) {
					await db.unsafe(
						'CREATE TABLE chain_two(id INTEGER PRIMARY KEY, parent_id INTEGER REFERENCES chain_one)',
					);
				},
				async down(db) {
					await db.unsafe('DROP TABLE chain_two');
				},
			},
			{
				name: '003_grandchild',
				async up(db) {
					await db.unsafe('CREATE TABLE chain_three(parent_id INTEGER REFERENCES chain_two)');
				},
				async down(db) {
					await db.unsafe('DROP TABLE chain_three');
				},
			},
		];

		const a = runPendingMigrations(
			pauseAfterCommit(first, 1, firstCommitted, resumeFirst),
			migrations,
		);

		void a.catch(() => {});
		let b: Promise<number> | undefined;

		try {
			await bounded(firstCommitted.promise);
			b = runPendingMigrations(
				pauseAfterCommit(second, 2, secondCommitted, resumeSecond),
				migrations,
			);
			void b.catch(() => {});
			await bounded(secondCommitted.promise);
			resumeFirst.resolve();
			expect(await bounded(a)).toBe(2);
			resumeSecond.resolve();
			expect(await bounded(b)).toBe(1);
			expect(
				await first.unsafe('SELECT name, batch FROM framework_migrations ORDER BY name'),
			).toEqual([
				{ name: '001_parent', batch: 1 },
				{ name: '002_child', batch: 2 },
				{ name: '003_grandchild', batch: 3 },
			]);
			expect(await rollbackDatabase(first, migrations)).toBe(1);
			expect(await first.unsafe("SELECT to_regclass('chain_two')::text AS name")).toEqual([
				{ name: 'chain_two' },
			]);
		} finally {
			resumeFirst.resolve();
			resumeSecond.resolve();
			await Promise.allSettled([a, ...(b ? [b] : [])]);
			await second.close();
		}
	}));

const inexact: [string, string, (schema: SchemaBuilder) => unknown][] = [
	[
		// Both indexes get the default name idx_order_line_sku_uniquePartial.
		'creates an index under a name that is taken',
		'42P07',
		(schema) =>
			schema.table('order_line', (table) =>
				table.partialIndex('sku', 'sku IS NOT NULL', { unique: true }),
			),
	],
	[
		'adds a column twice',
		'42701',
		(schema) => schema.table('order', (table) => table.text('note')),
	],
	[
		'drops a column that does not exist',
		'42703',
		(schema) => schema.table('order', (table) => table.dropColumn('nope')),
	],
	[
		'drops an index that does not exist',
		'42704',
		(schema) => schema.table('order', (table) => table.dropIndex('nope')),
	],
	['drops a table that does not exist', '42P01', (schema) => schema.drop('nope')],
	['drops a table that another references', '2BP01', (schema) => schema.drop('order')],
];

for (const [does, sqlState, up] of inexact) {
	test(`a migration that ${does} fails and is not recorded`, () =>
		postgres(async (db) => {
			const base = defineMigration({
				name: '001_orders',
				up(schema) {
					schema.create('order', (table) => {
						table.id();
						table.text('line_sku');
						table.text('note');
						table.partialIndex('line_sku', 'line_sku IS NOT NULL', { unique: true });
					});
					schema.create('order_line', (table) => {
						table.id();
						table.foreignId('order_id').constrained('order');
						table.text('sku');
					});
				},
				down() {},
			});

			const inexactMigration = defineMigration({
				name: '002_inexact',
				up: (schema) => void up(schema),
				down() {},
			});

			await expect(runPendingMigrations(db, [base, inexactMigration])).rejects.toMatchObject({
				message: expect.stringContaining('Migration 002_inexact failed during up.'),
				cause: { errno: sqlState },
			});
			expect(await db.unsafe('SELECT name FROM framework_migrations')).toEqual([
				{ name: '001_orders' },
			]);
		}));
}
