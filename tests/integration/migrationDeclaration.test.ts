import { describe, expect, test } from 'bun:test';

import { SQL } from 'bun';

import { defineMigration } from '#core/database/migrations/declaration';
import type { MigrationDatabase } from '#core/database/migrations/types';

import { postgresUrlOptions } from '../../src/core/database/postgresNative';
import { withIsolatedPostgres } from '../helpers/isolatedPostgres';

function adapter(sql: SQL): MigrationDatabase {
	return {
		async unsafe<T = unknown>(query: string, params: readonly unknown[] = []): Promise<T[]> {
			return [...(await sql.unsafe(query, [...params]))] as T[];
		},
	};
}

/** Runs `work` against a fresh PostgreSQL database, closing its pool and dropping the database. */
function withFixture(work: (db: MigrationDatabase, sql: SQL) => Promise<void>): Promise<void> {
	return withIsolatedPostgres(async (database) => {
		const sql = new SQL({ ...postgresUrlOptions(database.url), max: 1 });

		try {
			await work(adapter(sql), sql);
		} finally {
			await sql.close();
		}
	}, 'b3_migrations');
}

describe('declarative migrations', () => {
	test('executes PostgreSQL schema plans, supplies raw access, and forwards reset context', () =>
		withFixture(async (db) => {
			let downContext: unknown;

			const migration = defineMigration({
				name: 'products',
				async up(schema, selected) {
					schema.create('products', (table) => {
						table.id();
						table.string('title');
					});
					await selected.unsafe('CREATE TABLE migration_marker (value TEXT)');
					await selected.unsafe('INSERT INTO migration_marker VALUES ($1)', ['raw']);
				},
				async down(schema, selected, context) {
					downContext = context;
					schema.drop('products');
					await selected.unsafe('DROP TABLE migration_marker');
				},
			});

			await migration.up(db);
			await db.unsafe('INSERT INTO products (title) VALUES ($1)', ['Notebook']);
			expect(await db.unsafe('SELECT title FROM products')).toEqual([{ title: 'Notebook' }]);
			expect(await db.unsafe('SELECT value FROM migration_marker')).toEqual([{ value: 'raw' }]);
			const context = { operation: 'fresh' } as const;

			await migration.down(db, context);
			expect(downContext).toBe(context);
			expect(
				await db.unsafe(
					"SELECT to_regclass('products') AS products, to_regclass('migration_marker') AS marker",
				),
			).toEqual([{ products: null, marker: null }]);
		}));

	test('runs statements in the order written, raw ones and those of the database argument', () =>
		withFixture(async (db) => {
			const migration = defineMigration({
				name: 'rooms',
				async up(schema, selected) {
					schema.create('rooms', (table) => {
						table.id();
						table.integer('floor');
					});
					schema.raw('ALTER TABLE rooms ADD CONSTRAINT one_per_floor UNIQUE (floor)');
					await selected.unsafe('INSERT INTO rooms (floor) VALUES ($1)', [1]);
					schema.table('rooms', (table) => {
						table.text('label').nullable();
					});
					const rows = await selected.unsafe<{ id: number }>('SELECT id FROM rooms');

					for (const { id } of rows) {
						await selected.unsafe('UPDATE rooms SET label = $1 WHERE id = $2', ['first', id]);
					}

					schema.raw('ALTER TABLE rooms ALTER COLUMN label SET NOT NULL');
				},
				down(schema) {
					schema.raw('ALTER TABLE rooms DROP CONSTRAINT one_per_floor').drop('rooms');
				},
			});

			await migration.up(db);
			expect(await db.unsafe('SELECT floor, label FROM rooms')).toEqual([
				{ floor: 1, label: 'first' },
			]);
			await migration.down(db);
			expect(await db.unsafe("SELECT to_regclass('rooms') AS name")).toEqual([{ name: null }]);
		}));

	test('keeps that order for calls started at once', () =>
		withFixture(async (db) => {
			const migration = defineMigration({
				name: 'rooms',
				async up(schema, selected) {
					schema.create('rooms', (table) => {
						table.id();
					});
					schema.table('rooms', (table) => {
						table.text('label').nullable();
					});
					schema.table('rooms', (table) => {
						table.text('note').nullable();
					});
					await Promise.all(
						['x', 'y'].map((note) =>
							selected.unsafe('INSERT INTO rooms (note) VALUES ($1)', [note]),
						),
					);
				},
				down() {},
			});

			await migration.up(db);
			expect(await db.unsafe('SELECT note FROM rooms ORDER BY note')).toEqual([
				{ note: 'x' },
				{ note: 'y' },
			]);
		}));

	test('keeps that order inside a transaction of the database argument', () =>
		withFixture(async (db, sql) => {
			const migration = defineMigration({
				name: 'rooms',
				transactional: false,
				async up(schema, selected) {
					await selected.begin?.(async (transaction) => {
						schema.create('rooms', (table) => {
							table.id();
						});
						await transaction.unsafe('INSERT INTO rooms DEFAULT VALUES');
						schema.table('rooms', (table) => {
							table.text('label').nullable();
						});
					});
				},
				down() {},
			});

			await migration.up({
				unsafe: db.unsafe,
				begin: (work) => sql.begin((tx) => work(adapter(tx))),
			});
			// The statement collected last committed with the transaction.
			expect(await db.unsafe('SELECT id, label FROM rooms')).toEqual([{ id: 1, label: null }]);
		}));

	test('still runs the statements behind one whose failure the callback catches', () =>
		withFixture(async (db) => {
			const migration = defineMigration({
				name: 'rooms',
				transactional: false,
				async up(schema, selected) {
					schema.raw('ALTER TABLE missing ADD note text');
					schema.create('rooms', (table) => {
						table.id();
					});
					await selected.unsafe('SELECT 1').catch(() => {});
				},
				down() {},
			});

			await migration.up(db);
			expect(await db.unsafe("SELECT to_regclass('rooms')::text AS name")).toEqual([
				{ name: 'rooms' },
			]);
		}));

	test('captures immutable callbacks and supports ordinary rollback without context', () =>
		withFixture(async (db) => {
			let called = 0;

			const declaration = {
				name: 'original',
				up: () => {
					called++;
				},
				down: (_schema: unknown, _db: unknown, context: unknown = undefined) => {
					expect(context).toBeUndefined();
					called++;
				},
			};

			const migration = defineMigration(declaration);

			declaration.name = 'changed';
			declaration.up = () => {
				throw new Error('replaced');
			};
			expect(Object.isFrozen(migration)).toBe(true);
			expect(migration.name).toBe('original');
			await migration.up(db);
			await migration.down(db);
			expect(called).toBe(2);
		}));

	test('does not execute a queued plan when its async callback fails', () =>
		withFixture(async (db) => {
			const failure = new Error('declaration failed');

			const migration = defineMigration({
				name: 'failure',
				async up(schema) {
					schema.create('should_not_exist', (table) => {
						table.id();
					});
					await Promise.resolve();
					throw failure;
				},
				down() {},
			});

			await expect(migration.up(db)).rejects.toBe(failure);
			expect(await db.unsafe("SELECT to_regclass('should_not_exist') AS name")).toEqual([
				{ name: null },
			]);
		}));

	test('propagates SQL failure without pretending earlier raw work was rolled back', () =>
		withFixture(async (db) => {
			const migration = defineMigration({
				name: 'sql_failure',
				async up(schema, selected) {
					await selected.unsafe('CREATE TABLE retained_raw (id INTEGER)');
					schema.table('missing_table', (table) => {
						table.string('value');
					});
				},
				down() {},
			});

			await expect(migration.up(db)).rejects.toThrow();
			expect(await db.unsafe("SELECT to_regclass('retained_raw')::text AS name")).toEqual([
				{ name: 'retained_raw' },
			]);
		}));

	test('rejects invalid declarations before executing callbacks', () => {
		for (const value of [
			{ name: '', up() {}, down() {} },
			{ name: '   ', up() {}, down() {} },
			{ name: 42, up() {}, down() {} },
			{ name: 'missing_up', down() {} },
			{ name: 'missing_down', up() {} },
			{ name: 'bad_up', up: true, down() {} },
			{ name: 'bad_down', up() {}, down: 'no' },
			{ name: 'bad_transaction', transactional: 'false', up() {}, down() {} },
		]) {
			// Exercise malformed JavaScript callers at the public boundary.
			expect(() => defineMigration(value as never)).toThrow(TypeError);
		}
	});
});
