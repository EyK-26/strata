import { expect, test } from 'bun:test';

import type { MigrationDatabase } from '@getstrata/core/database/migrations/types';
import {
	createSchemaBuilder,
	resolveDatabaseDriver,
	Schema,
} from '@getstrata/core/database/schema';
import { SQL } from 'bun';

import { postgresUrlOptions } from '../../../../src/core/database/postgresNative';
import { withIsolatedPostgres } from '../../../helpers/isolatedPostgres';

test('a bound schema builder commits its queued statements to its own database', async () => {
	await withIsolatedPostgres(async (database) => {
		const sql = new SQL({ ...postgresUrlOptions(database.url), max: 1 });

		const db: MigrationDatabase = {
			async unsafe<T>(query: string) {
				return (await sql.unsafe(query)) as T[];
			},
		};

		try {
			const builder = createSchemaBuilder(
				db,
				resolveDatabaseDriver({ connection: ' PostgreSQL ' }),
			);

			builder.create('notes', (table) => {
				table.id();
				table.string('title', 80);
			});
			expect(await sql.unsafe("SELECT to_regclass('notes') AS name")).toEqual([{ name: null }]);

			await builder.commit();

			await sql.unsafe("INSERT INTO notes (title) VALUES ('first')");
			expect(await sql.unsafe('SELECT id::int AS id, title FROM notes')).toEqual([
				{ id: 1, title: 'first' },
			]);
		} finally {
			await sql.close();
		}
	}, 'schema_commit');
});

test('an untyped caller selecting an unknown driver is refused before anything compiles', () => {
	for (const driver of ['oracle', 'sqlite', null]) {
		expect(() => Schema.builder(driver as never)).toThrow(
			'Strata supports PostgreSQL ("pgsql") only.',
		);
	}

	expect(() => Schema.builder('oracle' as never)).toThrow('Unsupported database driver "oracle"');
});
