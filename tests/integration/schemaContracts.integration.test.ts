import { expect, test } from 'bun:test';
import { strict as assert } from 'node:assert';

import { SQL } from 'bun';

import { Schema } from '#core/database/schema/schema';

import { postgresUrlOptions } from '../../src/core/database/postgresNative';

const url = process.env.MIGRATION_DATABASE_URL;

const databaseTest = url ? test : test.skip;

databaseTest(
	'Postgres enforces builder constraints on create and populated alteration',
	async () => {
		if (!url) {
			throw new Error('MIGRATION_DATABASE_URL is required.');
		}

		const control = new SQL(postgresUrlOptions(url));

		const name = `schema_contract_${crypto.randomUUID().replaceAll('-', '')}`;

		let db: SQL | undefined;

		try {
			await control.unsafe(`CREATE DATABASE ${name}`);
			const target = new URL(url);

			target.pathname = `/${name}`;
			db = new SQL(postgresUrlOptions(target.href));
			await Schema.run(db, (schema) => {
				schema.create('orders', (table) => {
					table.integer('workspace_id');
					table.integer('id');
					table.unique(['workspace_id', 'id'], 'order_identity');
				});
				schema.create('payments', (table) => {
					table.text('id').primary();
					table.integer('workspace_id');
					table.integer('order_id');
					table.string('note', 500);
					table.text('provider_key');
					table.unique('provider_key', 'provider_identity');
					table.foreignKey(['workspace_id', 'order_id'], 'orders', ['workspace_id', 'id'], {
						name: 'payment_binding',
					});
					table.check('order_id > 0 AND workspace_id > 0', 'positive_identity');
				});
			});
			await db.unsafe('INSERT INTO orders VALUES (1,1),(2,2)');
			const connection = db;

			const insert = (id: string, workspace: number, order: number, note: string, key: string) =>
				connection.unsafe('INSERT INTO payments VALUES ($1,$2,$3,$4,$5)', [
					id,
					workspace,
					order,
					note,
					key,
				]);

			await insert('good', 1, 1, 'x'.repeat(500), 'key');
			await assert.rejects(
				async () => await insert('long', 1, 1, 'x'.repeat(501), 'other'),
				/too long/,
			);
			await assert.rejects(
				async () => await insert('cross', 2, 1, 'valid', 'other'),
				/payment_binding/,
			);
			await assert.rejects(
				async () => await insert('duplicate', 1, 1, 'valid', 'key'),
				/provider_identity/,
			);
			await db.unsafe('INSERT INTO orders VALUES (0,0)');
			await assert.rejects(
				async () => await insert('invalid', 0, 0, 'valid', 'other'),
				/positive_identity/,
			);
			await Schema.run(db, (schema) => {
				schema.table('payments', (table) => {
					table.timestamp('paid_at').nullable();
					table.text('intent').nullable().unique();
					table.check('(paid_at IS NULL) = (intent IS NULL)', 'verified_identity');
				});
			});
			await assert.rejects(
				async () => await connection.unsafe('UPDATE payments SET paid_at=NOW()'),
				/verified_identity/,
			);
			await db.unsafe("UPDATE payments SET paid_at=NOW(),intent='pi_fixture'");
			expect((await db.unsafe('SELECT count(*)::int AS n FROM payments'))[0].n).toBe(1);
		} finally {
			await db?.close();
			await control.unsafe(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
			await control.close();
		}
	},
);

import type { MigrationDatabase } from '#core/database/migrations/types';

import { withIsolatedPostgres } from '../helpers/isolatedPostgres';

async function createBindings(db: MigrationDatabase) {
	await Schema.run(db, (schema) => {
		schema.create('parent', (table) => {
			table.integer('workspace_id');
			table.integer('id');
			table.unique(['workspace_id', 'id'], 'parent_identity');
		});
		schema.create('child', (table) => {
			table.integer('workspace_id');
			table.integer('parent_id');
			table.string('provider_key', 100);
			table.unique('provider_key', 'child_identity');
			table.foreignKey(['workspace_id', 'parent_id'], 'parent', ['workspace_id', 'id']);
			table.check('workspace_id > 0', 'positive_workspace');
			table.index('parent_id', { name: 'child_lookup' });
		});
	});
}

test('PostgreSQL enforces generated composite bindings, uniqueness, checks and indexes', () =>
	withIsolatedPostgres(async (database) => {
		const db = new SQL({ ...postgresUrlOptions(database.url), max: 1 });

		try {
			await createBindings(db);
			await db.unsafe('INSERT INTO parent VALUES (1,1),(2,2),(0,0)');
			await db.unsafe("INSERT INTO child VALUES (1,1,'key')");
			await assert.rejects(
				() => db.unsafe("INSERT INTO child VALUES (2,1,'other')"),
				/foreign key constraint/,
			);
			await assert.rejects(
				() => db.unsafe("INSERT INTO child VALUES (1,1,'key')"),
				/child_identity/,
			);
			await assert.rejects(
				() => db.unsafe("INSERT INTO child VALUES (0,0,'other')"),
				/positive_workspace/,
			);
			expect(
				Array.from(
					await db.unsafe<{ indexname: string }[]>(
						"SELECT indexname FROM pg_indexes WHERE tablename='child' ORDER BY indexname",
					),
				).map((row) => row.indexname),
			).toContain('child_lookup');
			expect(
				(
					await db.unsafe<{ n: number }[]>(
						'SELECT count(*)::int AS n FROM information_schema.columns WHERE table_name=$1',
						['child'],
					)
				)[0]?.n,
			).toBe(3);
		} finally {
			await db.close();
		}
	}, 'b2_schema_contract'));

test('a column created or added later fills in its default and enforces its check', () =>
	withIsolatedPostgres(async (database) => {
		const db = new SQL({ ...postgresUrlOptions(database.url), max: 1 });

		try {
			await Schema.run(db, (schema) => {
				schema.create('items', (table) => {
					table.string('name', 20).default("it's new");
					table.integer('stock').default(3).check('stock >= 0');
				});
			});
			await db.unsafe('INSERT INTO items DEFAULT VALUES');
			await Schema.run(db, (schema) => {
				schema.table('items', (table) => {
					table.integer('reserved').default(0).check('reserved <= stock');
				});
			});

			expect(Array.from(await db.unsafe('SELECT * FROM items'))).toEqual([
				{ name: "it's new", stock: 3, reserved: 0 },
			]);

			for (const refused of ['stock = -1', 'reserved = 4']) {
				await expect(db.unsafe(`UPDATE items SET ${refused}`)).rejects.toMatchObject({
					errno: '23514',
				});
			}
		} finally {
			await db.close();
		}
	}, 'column_check'));
