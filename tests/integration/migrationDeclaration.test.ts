import { describe, expect, test } from 'bun:test';

import { runWithSqlDialect } from '@getstrata/core/database/dialect';
import { defineMigration } from '@getstrata/core/database/migrations/declaration';
import type { MigrationDatabase } from '@getstrata/core/database/migrations/types';
import { SQL } from 'bun';

import { postgresUrlOptions } from '../../src/core/database/postgresNative';
import { withIsolatedPostgres } from '../helpers/isolatedPostgres';

/** Runs `work` against a fresh PostgreSQL database, closing its pool and dropping the database. */
function withFixture(work: (db: MigrationDatabase) => Promise<void>): Promise<void> {
	return withIsolatedPostgres(async (database) => {
		const sql = new SQL({ ...postgresUrlOptions(database.url), max: 1 });

		const db: MigrationDatabase = {
			async unsafe<T = unknown>(query: string, params: readonly unknown[] = []): Promise<T[]> {
				return [...(await sql.unsafe(query, [...params]))] as T[];
			},
		};

		try {
			await work(db);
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
					expect(selected).toBe(db);
					schema.create('products', (table) => {
						table.id();
						table.string('title');
					});
					await selected.unsafe('CREATE TABLE migration_marker (value TEXT)');
					await selected.unsafe('INSERT INTO migration_marker VALUES ($1)', ['raw']);
				},
				async down(schema, selected, context) {
					expect(selected).toBe(db);
					downContext = context;
					schema.drop('products');
					await selected.unsafe('DROP TABLE migration_marker');
				},
			});

			await runWithSqlDialect('pgsql', () => migration.up(db));
			await db.unsafe('INSERT INTO products (title) VALUES ($1)', ['Notebook']);
			expect(await db.unsafe('SELECT title FROM products')).toEqual([{ title: 'Notebook' }]);
			expect(await db.unsafe('SELECT value FROM migration_marker')).toEqual([{ value: 'raw' }]);
			const context = { operation: 'fresh' } as const;

			await runWithSqlDialect('pgsql', () => migration.down(db, context));
			expect(downContext).toBe(context);
			expect(
				await db.unsafe(
					"SELECT to_regclass('products') AS products, to_regclass('migration_marker') AS marker",
				),
			).toEqual([{ products: null, marker: null }]);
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
			await runWithSqlDialect('pgsql', async () => {
				await migration.up(db);
				await migration.down(db);
			});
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

			await expect(runWithSqlDialect('pgsql', () => migration.up(db))).rejects.toBe(failure);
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

			await expect(runWithSqlDialect('pgsql', () => migration.up(db))).rejects.toThrow();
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
