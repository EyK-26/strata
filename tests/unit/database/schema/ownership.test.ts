import { describe, expect, test } from 'bun:test';

import { freshDatabase, runPendingMigrations } from '#core/database/migrations/runner';
import type { MigrationDatabase } from '#core/database/migrations/types';
import { Schema } from '#core/database/schema/schema';

import { createSchemaBuilder } from '../../../helpers/schemaBuilder';

const build = () =>
	Schema.builder().create('owned', (table) => {
		table.id();
	});

describe('schema ownership', () => {
	test('builders need no context and migration writers require native transactions', async () => {
		let effects = 0;

		const db: MigrationDatabase = {
			async unsafe<T>() {
				effects++;

				return [] as T[];
			},
		};

		expect(Schema.builder().toSql()).toEqual([]);
		expect(createSchemaBuilder(db).toSql()).toEqual([]);
		await expect(runPendingMigrations(db, [])).rejects.toThrow('transaction-capable connection');
		await expect(freshDatabase(db, [], { environment: { APP_ENV: 'test' } })).rejects.toThrow(
			'transaction-capable connection',
		);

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
