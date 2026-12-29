import { expect, test } from 'bun:test';

import { SQL } from 'bun';

import { Schema } from '#core/database/schema/schema';

import { postgresUrlOptions } from '../../src/core/database/postgresNative';
import { withIsolatedPostgres } from '../helpers/isolatedPostgres';

test('PostgreSQL installs both unnamed unique indexes with a shared long name prefix', () =>
	withIsolatedPostgres(async (database) => {
		const db = new SQL(postgresUrlOptions(database.url));

		const name = `invoices_${'a'.repeat(48)}`;

		try {
			await Schema.run(db, (schema) => {
				schema.create(name, (table) => {
					table.id();
					table.string('external_invoice_first');
					table.string('external_invoice_second');
				});
				schema.table(name, (table) => {
					table.unique('external_invoice_first');
					table.unique('external_invoice_second');
				});
			});
			await db.unsafe(
				`INSERT INTO "${name}" (external_invoice_first, external_invoice_second) VALUES ('first', 'second')`,
			);
			await expect(
				db.unsafe(
					`INSERT INTO "${name}" (external_invoice_first, external_invoice_second) VALUES ('first', 'other')`,
				),
			).rejects.toThrow(/unique/i);
			await expect(
				db.unsafe(
					`INSERT INTO "${name}" (external_invoice_first, external_invoice_second) VALUES ('other', 'second')`,
				),
			).rejects.toThrow(/unique/i);
		} finally {
			await db.close();
		}
	}, 'long_index_names'));

test('PostgreSQL applies column-level ALTER uniqueness together with the rest of its schema plan', () =>
	withIsolatedPostgres(async (database) => {
		const db = new SQL({ ...postgresUrlOptions(database.url), max: 1 });

		try {
			await Schema.run(db, (schema) => {
				schema.create('invoices', (table) => {
					table.id();
					table.string('description');
				});
			});
			await db.unsafe('INSERT INTO invoices(description) VALUES ($1),($2)', [
				'Příliš žluťoučký',
				'Existing invoice',
			]);
			await Schema.run(db, (schema) => {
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
		const db = new SQL({ ...postgresUrlOptions(database.url), max: 1 });

		try {
			await Schema.run(db, (schema) => {
				schema.create('invoices', (table) => {
					table.id();
					table.string('description');
				});
			});
			await db.unsafe('INSERT INTO invoices(description) VALUES ($1),($2)', [
				'Příliš žluťoučký',
				'Existing invoice',
			]);
			await Schema.run(db, (schema) => {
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
			await Schema.run(db, (schema) => {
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
		const db = new SQL({ ...postgresUrlOptions(database.url), max: 1 });

		try {
			await Schema.run(db, (schema) => {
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

test('id() added to a table gives it a primary key, and PostgreSQL refuses a second one', () =>
	withIsolatedPostgres(async (database) => {
		const db = new SQL({ ...postgresUrlOptions(database.url), max: 1 });

		const primaryKeys = async (table: string) =>
			Array.from(
				await db.unsafe<{ definition: string }[]>(
					"SELECT pg_get_constraintdef(oid) AS definition FROM pg_constraint WHERE conrelid = to_regclass($1) AND contype = 'p'",
					[table],
				),
			).map((row) => row.definition);

		try {
			await db.unsafe('CREATE TABLE keyless (label TEXT)');
			await db.unsafe("INSERT INTO keyless (label) VALUES ('a'), ('b')");
			await Schema.run(db, (schema) => {
				schema.table('keyless', (table) => table.id());
			});
			expect(await primaryKeys('keyless')).toEqual(['PRIMARY KEY (id)']);

			await db.unsafe('CREATE TABLE keyed (code TEXT PRIMARY KEY)');
			await expect(
				Schema.run(db, (schema) => {
					schema.table('keyed', (table) => table.id());
				}),
			).rejects.toThrow('multiple primary keys');
			expect(await primaryKeys('keyed')).toEqual(['PRIMARY KEY (code)']);
		} finally {
			await db.close();
		}
	}, 'b2_unique_alter'));
