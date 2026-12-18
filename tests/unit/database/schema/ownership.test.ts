import { describe, expect, test } from 'bun:test';

import { currentSqlDialect } from '@getstrata/core/database/dialect';
import { freshDatabase, migrateDatabase } from '@getstrata/core/database/migrations/runner';
import type { MigrationDatabase } from '@getstrata/core/database/migrations/types';
import {
	createSchemaBuilder,
	resolveDatabaseDriver,
	Schema,
} from '@getstrata/core/database/schema';

import { restoreEnvVar } from '../../../helpers/restoreEnv';

const build = () =>
	Schema.builder().create('owned', (table) => {
		table.id();
	});

describe('schema dialect ownership', () => {
	test('builders need no dialect context and migration writers require native transactions', async () => {
		let effects = 0;

		const db: MigrationDatabase = {
			async unsafe<T>() {
				effects++;

				return [] as T[];
			},
		};

		expect(Schema.builder().toSql()).toEqual([]);
		expect(createSchemaBuilder(db).toSql()).toEqual([]);
		for (const advisoryLock of [false, true]) {
			await expect(migrateDatabase(db, [], { advisoryLock })).rejects.toThrow(
				'transaction-capable connection',
			);
			await expect(freshDatabase(db, [], { advisoryLock })).rejects.toThrow(
				'transaction-capable connection',
			);
		}

		expect(effects).toBe(0);
	});

	test('driver resolution uses only explicit options, including URL and normalized aliases', () => {
		const previousConnection = process.env.DB_CONNECTION;

		const previousUrl = process.env.DATABASE_URL;

		process.env.DB_CONNECTION = 'sqlite';
		process.env.DATABASE_URL = 'sqlite::memory:';
		try {
			expect(() => resolveDatabaseDriver({})).toThrow('explicit database connection');
			expect(resolveDatabaseDriver({ connection: ' PostgreSQL ' })).toBe('pgsql');
			expect(() =>
				resolveDatabaseDriver({ connection: ' SQLite ', url: 'postgres://ignored' }),
			).toThrow('Unsupported DB_CONNECTION:  SQLite . Strata supports PostgreSQL only.');
			expect(() => resolveDatabaseDriver({ connection: 'mysql' })).toThrow(
				'Unsupported DB_CONNECTION',
			);
			for (const url of [
				'postgres://host/database',
				'postgresql://host/database',
				'postgres:database',
			]) {
				expect(resolveDatabaseDriver({ url })).toBe('pgsql');
			}

			expect(() => resolveDatabaseDriver({ url: 'mysql://host/database' })).toThrow(
				'explicit database connection',
			);
			expect(() => resolveDatabaseDriver({ url: 'sqlite::memory:' })).toThrow(
				'Strata supports PostgreSQL only',
			);
			expect(() => resolveDatabaseDriver({ connection: 'unknown' })).toThrow(
				'Unsupported DB_CONNECTION',
			);
			expect(() => resolveDatabaseDriver({ url: 'https://host/database' })).toThrow(
				'explicit database connection',
			);
		} finally {
			restoreEnvVar('DB_CONNECTION', previousConnection);
			restoreEnvVar('DATABASE_URL', previousUrl);
		}
	});

	test("builders with and without the legacy 'pgsql' argument compile the same SQL", () => {
		const explicit = Schema.builder('pgsql');

		explicit.create('owned', (table) => {
			table.id();
		});
		expect(explicit.toSql()[0]).toContain('"id" SERIAL PRIMARY KEY');
		const implicit = Schema.builder();

		implicit.create('owned', (table) => {
			table.id();
		});
		expect(implicit.toSql()).toEqual(explicit.toSql());
		expect(currentSqlDialect().driver).toBe('pgsql');
	});

	test('concurrent PostgreSQL schema builders and commits stay owned across awaits', async () => {
		let release!: () => void;

		const ready = new Promise<void>((resolve) => {
			release = resolve;
		});

		const results = await Promise.all([
			(async () => {
				await ready;

				return build().toSql();
			})(),
			(async () => {
				const statements: string[] = [];

				const db: MigrationDatabase = {
					async unsafe<T>(sql: string) {
						statements.push(sql);

						return [] as T[];
					},
				};

				const builder = createSchemaBuilder(db);

				release();
				await Promise.resolve();
				builder.create('owned', (table) => {
					table.id();
				});
				await builder.execute(db);

				return statements;
			})(),
		]);

		expect(results[0]?.[0]).toContain('"id" SERIAL PRIMARY KEY');
		expect(results[1]?.[0]).toContain('"id" SERIAL PRIMARY KEY');
	});

	test('PostgreSQL driver resolution ignores the ambient environment and normalizes aliases', () => {
		const previousConnection = process.env.DB_CONNECTION;

		const previousUrl = process.env.DATABASE_URL;

		process.env.DB_CONNECTION = 'pgsql';
		process.env.DATABASE_URL = 'postgres://ambient/ignored';
		try {
			expect(() => resolveDatabaseDriver({})).toThrow('explicit database connection');
			expect(resolveDatabaseDriver({ connection: ' PostgreSQL ' })).toBe('pgsql');
			expect(resolveDatabaseDriver({ connection: 'pgsql', url: 'mysql://ignored' })).toBe('pgsql');
			expect(() => resolveDatabaseDriver({ connection: 'mysql' })).toThrow(
				'Unsupported DB_CONNECTION',
			);
			for (const url of [
				'postgres://host/database',
				'postgresql://host/database',
				'postgres:database',
			]) {
				expect(resolveDatabaseDriver({ url })).toBe('pgsql');
			}

			expect(() => resolveDatabaseDriver({ url: 'mysql://host/database' })).toThrow(
				'explicit database connection',
			);
			expect(() => resolveDatabaseDriver({ connection: 'unknown' })).toThrow(
				'Unsupported DB_CONNECTION',
			);
			expect(() => resolveDatabaseDriver({ url: 'https://host/database' })).toThrow(
				'explicit database connection',
			);
		} finally {
			restoreEnvVar('DB_CONNECTION', previousConnection);
			restoreEnvVar('DATABASE_URL', previousUrl);
		}
	});
});
