import { expect, test } from 'bun:test';

import { Schema } from '@getstrata/core/database/schema';
import { SQL } from 'bun';

import { postgresUrlOptions } from '../../src/core/database/postgresNative';
import { withIsolatedPostgres } from '../helpers/isolatedPostgres';

test('schema creation rejects drift and concurrent indexes report conflicting definitions', () =>
	withIsolatedPostgres(async (database) => {
		const db = new SQL({ ...postgresUrlOptions(database.url), max: 1 });

		try {
			await db.unsafe('CREATE TABLE orders (id integer primary key, total integer)');
			await expect(
				Schema.run(db, 'pgsql', (schema) => {
					schema.create('orders', (table) => table.text('address'));
				}),
			).rejects.toThrow('already exists');
			const index = Schema.builder('pgsql').table('orders', (table) => {
				table.index('total', { name: 'orders_total', concurrently: true, order: 'desc' });
			});

			expect(index.toSql()).toEqual([
				'CREATE INDEX CONCURRENTLY "orders_total" ON "orders"("total" DESC)',
			]);
			await index.execute(db);
			await expect(index.execute(db)).rejects.toThrow('already exists');
			const rows = await db.unsafe<{ valid: boolean }[]>(
				"SELECT indisvalid AS valid FROM pg_index WHERE indexrelid = 'orders_total'::regclass",
			);

			expect(rows[0]?.valid).toBe(true);
		} finally {
			await db.close();
		}
	}, 'schema_drift'));
