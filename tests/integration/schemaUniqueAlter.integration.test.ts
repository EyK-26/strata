import { expect, test } from 'bun:test';

import { Schema, UnsupportedSchemaFeatureError } from '@getstrata/core/database/schema';
import { createSqliteConnection } from '@getstrata/core/database/sqliteConnection';
import { SQL } from 'bun';

import { withIsolatedPostgres } from '../helpers/isolatedPostgres';

// SQLite-only limitation (delete with the driver); the PostgreSQL contract follows below.
test('SQLite rejects column-level ALTER uniqueness before executing any part of a schema plan', async () => {
	const db = createSqliteConnection(':memory:');

	try {
		await Schema.run(db, 'sqlite', (schema) => {
			schema.create('invoices', (table) => {
				table.id();
				table.string('description');
			});
		});
		await db.unsafe('INSERT INTO invoices(description) VALUES (?),(?)', [
			'Příliš žluťoučký',
			'Existing invoice',
		]);
		await expect(
			Schema.run(db, 'sqlite', (schema) => {
				schema.create('must_not_exist', (table) => table.id());
				schema.table('invoices', (table) => table.string('must_not_be_added').nullable());
				schema.table('invoices', (table) => table.uuid('external_id').nullable().unique());
			}),
		).rejects.toBeInstanceOf(UnsupportedSchemaFeatureError);
		expect(await db.unsafe("SELECT name FROM sqlite_schema WHERE name='must_not_exist'")).toEqual(
			[],
		);
		expect(
			(await db.unsafe<{ name: string }>('PRAGMA table_info(invoices)')).map((row) => row.name),
		).toEqual(['id', 'description']);
		expect(await db.unsafe('SELECT description FROM invoices ORDER BY id')).toEqual([
			{ description: 'Příliš žluťoučký' },
			{ description: 'Existing invoice' },
		]);
	} finally {
		await db.close?.();
	}
});

test('PostgreSQL applies column-level ALTER uniqueness together with the rest of its schema plan', () =>
	withIsolatedPostgres(async (database) => {
		const db = new SQL(database.url, { max: 1 });

		try {
			await Schema.run(db, 'pgsql', (schema) => {
				schema.create('invoices', (table) => {
					table.id();
					table.string('description');
				});
			});
			await db.unsafe('INSERT INTO invoices(description) VALUES ($1),($2)', [
				'Příliš žluťoučký',
				'Existing invoice',
			]);
			await Schema.run(db, 'pgsql', (schema) => {
				schema.create('created_with_plan', (table) => table.id());
				schema.table('invoices', (table) => table.string('added_with_plan').nullable());
				schema.table('invoices', (table) => table.uuid('external_id').nullable().unique());
			});
			expect(
				Array.from(await db.unsafe("SELECT to_regclass('created_with_plan')::text AS created")),
			).toEqual([{ created: 'created_with_plan' }]);
			expect(
				Array.from(
					await db.unsafe<{ column_name: string }[]>(
						"SELECT column_name FROM information_schema.columns WHERE table_name='invoices' ORDER BY ordinal_position",
					),
				).map((row) => row.column_name),
			).toEqual(['id', 'description', 'added_with_plan', 'external_id']);
			const id = crypto.randomUUID();

			await db.unsafe('UPDATE invoices SET external_id=$1 WHERE id=1', [id]);
			await expect(
				db.unsafe('UPDATE invoices SET external_id=$1 WHERE id=2', [id]),
			).rejects.toThrow(/unique/i);
		} finally {
			await db.close();
		}
	}, 'b2_unique_alter'));

test('explicit unique-index addition preserves populated rows, nullable identities, constraints and rollback', () =>
	withIsolatedPostgres(async (database) => {
		const db = new SQL(database.url, { max: 1 });

		try {
			await Schema.run(db, 'pgsql', (schema) => {
				schema.create('invoices', (table) => {
					table.id();
					table.string('description');
				});
			});
			await db.unsafe('INSERT INTO invoices(description) VALUES ($1),($2)', [
				'Příliš žluťoučký',
				'Existing invoice',
			]);
			await Schema.run(db, 'pgsql', (schema) => {
				schema.table('invoices', (table) => {
					table.uuid('external_id').nullable();
					table.unique('external_id', 'invoice_external_identity');
				});
			});
			expect(
				Array.from(await db.unsafe('SELECT description, external_id FROM invoices ORDER BY id')),
			).toEqual([
				{ description: 'Příliš žluťoučký', external_id: null },
				{ description: 'Existing invoice', external_id: null },
			]);
			const id = crypto.randomUUID();

			await db.unsafe('UPDATE invoices SET external_id=$1 WHERE id=1', [id]);
			await expect(
				db.unsafe('UPDATE invoices SET external_id=$1 WHERE id=2', [id]),
			).rejects.toThrow(/unique/i);
			await expect(
				db.unsafe('INSERT INTO invoices(description,external_id) VALUES ($1,$2)', [
					'duplicate',
					id,
				]),
			).rejects.toThrow(/unique/i);
			expect(
				Array.from(
					await db.unsafe<{ indexdef: string }[]>(
						"SELECT indexdef FROM pg_indexes WHERE indexname='invoice_external_identity'",
					),
				).map((row) => row.indexdef.startsWith('CREATE UNIQUE INDEX')),
			).toEqual([true]);
			expect(
				(await db.unsafe<{ n: number }[]>('SELECT count(*)::int AS n FROM invoices'))[0]?.n,
			).toBe(2);
			await Schema.run(db, 'pgsql', (schema) => {
				schema.table('invoices', (table) => table.dropIndex('invoice_external_identity'));
				schema.table('invoices', (table) => table.dropColumn('external_id'));
			});
			expect(Array.from(await db.unsafe('SELECT description FROM invoices ORDER BY id'))).toEqual([
				{ description: 'Příliš žluťoučký' },
				{ description: 'Existing invoice' },
			]);
		} finally {
			await db.close();
		}
	}, 'b2_unique_alter'));

test('CREATE retains column-level UUID uniqueness', () =>
	withIsolatedPostgres(async (database) => {
		const db = new SQL(database.url, { max: 1 });

		try {
			await Schema.run(db, 'pgsql', (schema) => {
				schema.create('invoices', (table) => {
					table.id();
					table.uuid('external_id').nullable().unique();
				});
			});
			const id = crypto.randomUUID();

			await db.unsafe('INSERT INTO invoices(external_id) VALUES ($1),(NULL),(NULL)', [id]);
			await expect(
				db.unsafe('INSERT INTO invoices(external_id) VALUES ($1)', [id]),
			).rejects.toThrow(/unique/i);
			expect(
				(await db.unsafe<{ n: number }[]>('SELECT count(*)::int AS n FROM invoices'))[0]?.n,
			).toBe(3);
		} finally {
			await db.close();
		}
	}, 'b2_unique_alter'));
