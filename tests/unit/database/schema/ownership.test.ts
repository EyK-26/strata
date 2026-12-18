import { describe, expect, test } from 'bun:test';

import { freshDatabase, migrateDatabase } from '@getstrata/core/database/migrations/runner';
import type { MigrationDatabase } from '@getstrata/core/database/migrations/types';
import { createSchemaBuilder, Schema } from '@getstrata/core/database/schema';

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
});
