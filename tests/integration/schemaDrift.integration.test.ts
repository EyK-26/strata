import { expect, test } from 'bun:test';

import { SQL } from 'bun';

import { Schema } from '#core/database/schema/schema';

import { postgresUrlOptions } from '../../src/core/database/postgresNative';
import { withIsolatedPostgres } from '../helpers/isolatedPostgres';

test('schema creation rejects drift and concurrent indexes report conflicting definitions', () =>
	withIsolatedPostgres(async (database) => {
		const db = new SQL({ ...postgresUrlOptions(database.url), max: 1 });

		try {
			await db.unsafe('CREATE TABLE orders (id integer primary key, total integer)');
			await expect(
				Schema.run(db, (schema) => {
					schema.create('orders', (table) => table.text('address'));
				}),
			).rejects.toThrow('already exists');
			const createIndex = () =>
				Schema.builder().table('orders', (table) => {
					table.index('total', { name: 'orders_total', concurrently: true, order: 'desc' });
				});

			const index = createIndex();

			expect(index.toSql()).toEqual([
				'CREATE INDEX CONCURRENTLY "orders_total" ON "orders"("total" DESC)',
			]);
			await index.execute(db);
			await expect(createIndex().execute(db)).rejects.toThrow('already exists');
			const rows = await db.unsafe<{ valid: boolean }[]>(
				"SELECT indisvalid AS valid FROM pg_index WHERE indexrelid = 'orders_total'::regclass",
			);

			expect(rows[0]?.valid).toBe(true);
		} finally {
			await db.close();
		}
	}, 'schema_drift'));
