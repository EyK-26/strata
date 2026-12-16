import { expect, test } from 'bun:test';

import { dialectFor } from '@getstrata/core/database/dialect';
import { Schema } from '@getstrata/core/database/schema';
import { SQL } from 'bun';

import type { DatabaseConnection } from '../../src/core/database/connectionContracts';
import { postgresUrlOptions } from '../../src/core/database/postgresNative';

for (const driver of ['pgsql'] as const) {
	const enabled = Boolean(process.env.MIGRATION_DATABASE_URL);

	(enabled ? test : test.skip)(
		`${driver}: bigId generates values beyond signed 32-bit range`,
		async () => {
			const pool = new SQL(postgresUrlOptions(process.env.MIGRATION_DATABASE_URL ?? ''));

			const db: DatabaseConnection = {
				async unsafe<T>(text: string, params: readonly unknown[] = []) {
					return pool.unsafe<T[]>(text, [...params]);
				},
				close: () => pool.close(),
			};

			const name = `big_id_${crypto.randomUUID().replaceAll('-', '')}`;

			const quote = dialectFor(driver).quoteIdentifier;

			const table = quote(name);

			const childName = `${name}_child`;

			const childTable = quote(childName);

			try {
				await Schema.run(db, driver, (schema) => {
					schema.create(name, (columns) => {
						columns.bigId('order_id');
						columns.string('label');
					});
					schema.create(childName, (columns) => {
						columns.id();
						columns.foreignId('order_id').references(name, 'order_id').cascadeOnDelete();
					});
				});
				await db.unsafe(`INSERT INTO ${table} (label) VALUES ('first')`);
				expect(
					Number(
						(await db.unsafe<{ order_id: number | string }>(`SELECT order_id FROM ${table}`))[0]
							?.order_id,
					),
				).toBe(1);

				await db.unsafe("SELECT setval(pg_get_serial_sequence($1,'order_id'),2147483647)", [name]);

				await db.unsafe(`INSERT INTO ${table} (label) VALUES ('second')`);
				const rows = await db.unsafe<{ order_id: number | string }>(
					`SELECT order_id FROM ${table} WHERE label='second'`,
				);

				expect(Number(rows[0]?.order_id)).toBe(2147483648);
				const [linked] = await db.unsafe<{ order_id: string }>(
					`INSERT INTO ${childTable} (order_id) VALUES (2147483648) RETURNING order_id::text`,
				);

				expect(linked?.order_id).toBe('2147483648');
				await expect(
					db.unsafe(`INSERT INTO ${childTable} (order_id) VALUES (2147483649)`),
				).rejects.toThrow(/foreign key/);
				await expect(
					db.unsafe(`INSERT INTO ${table} (order_id,label) VALUES (2147483648,'duplicate')`),
				).rejects.toThrow();
			} finally {
				try {
					await db.unsafe(`DROP TABLE IF EXISTS ${childTable}`);
					await db.unsafe(`DROP TABLE IF EXISTS ${table}`);
				} finally {
					await db.close?.();
				}
			}
		},
	);
}
