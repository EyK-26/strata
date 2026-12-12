import { expect, test } from 'bun:test';
import { strict as assert } from 'node:assert';

import { Schema } from '@getstrata/core/database/schema';
import { SQL } from 'bun';

const url = process.env.MIGRATION_DATABASE_URL;

const databaseTest = url ? test : test.skip;

databaseTest(
	'Postgres enforces builder constraints on create and populated alteration',
	async () => {
		if (!url) {
			throw new Error('MIGRATION_DATABASE_URL is required.');
		}

		const control = new SQL(url);

		const name = `schema_contract_${crypto.randomUUID().replaceAll('-', '')}`;

		let db: SQL | undefined;

		try {
			await control.unsafe(`CREATE DATABASE ${name}`);
			const target = new URL(url);

			target.pathname = `/${name}`;
			db = new SQL(target.href);
			await Schema.run(db, 'pgsql', (schema) => {
				schema.create('orders', (table) => {
					table.integer('tenant_id');
					table.integer('id');
					table.unique(['tenant_id', 'id'], 'order_identity');
				});
				schema.create('payments', (table) => {
					table.text('id').primary();
					table.integer('tenant_id');
					table.integer('order_id');
					table.string('note', 500);
					table.text('provider_key');
					table.unique('provider_key', 'provider_identity');
					table.foreignKey(['tenant_id', 'order_id'], 'orders', ['tenant_id', 'id'], {
						name: 'payment_binding',
					});
					table.check('order_id > 0 AND tenant_id > 0', 'positive_identity');
				});
			});
			await db.unsafe('INSERT INTO orders VALUES (1,1),(2,2)');
			const connection = db;

			const insert = (id: string, tenant: number, order: number, note: string, key: string) =>
				connection.unsafe('INSERT INTO payments VALUES ($1,$2,$3,$4,$5)', [
					id,
					tenant,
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
			await Schema.run(db, 'pgsql', (schema) => {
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

// Exercise the same public compiler with the real SQLite parser and the real PostgreSQL parser.
import { Database } from 'bun:sqlite';

import type { MigrationDatabase } from '@getstrata/core/database/migrations/types';
import type { DatabaseDriver } from '@getstrata/core/database/schema/driver';

import { withIsolatedPostgres } from '../helpers/isolatedPostgres';

async function createBindings(db: MigrationDatabase, driver: DatabaseDriver) {
	await Schema.run(db, driver, (schema) => {
		schema.create('parent', (table) => {
			table.integer('tenant_id');
			table.integer('id');
			table.unique(['tenant_id', 'id'], 'parent_identity');
		});
		schema.create('child', (table) => {
			table.integer('tenant_id');
			table.integer('parent_id');
			table.string('provider_key', 100);
			table.unique('provider_key', 'child_identity');
			table.foreignKey(['tenant_id', 'parent_id'], 'parent', ['tenant_id', 'id']);
			table.check('tenant_id > 0', 'positive_tenant');
			table.index('parent_id', { name: 'child_lookup' });
		});
	});
}

test('PostgreSQL enforces generated composite bindings, uniqueness, checks and indexes', () =>
	withIsolatedPostgres(async (database) => {
		const db = new SQL(database.url, { max: 1 });

		try {
			await createBindings(db, 'pgsql');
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
				/positive_tenant/,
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

// SQLite-only: its ALTER limitations (delete with the driver).
test('SQLite enforces generated composite bindings, uniqueness and checks', async () => {
	const sqlite = new Database(':memory:');

	const db: MigrationDatabase = {
		async unsafe<T>(query: string, params: unknown[] = []) {
			return sqlite.query(query).all(...(params as Array<string | number>)) as T[];
		},
	};

	try {
		sqlite.exec('PRAGMA foreign_keys=ON');
		await createBindings(db, 'sqlite');
		await db.unsafe('INSERT INTO parent VALUES (1,1),(2,2),(0,0)');
		await db.unsafe("INSERT INTO child VALUES (1,1,'key')");
		await assert.rejects(() => db.unsafe("INSERT INTO child VALUES (2,1,'other')"), /FOREIGN KEY/);
		await assert.rejects(() => db.unsafe("INSERT INTO child VALUES (1,1,'key')"), /UNIQUE/);
		await assert.rejects(() => db.unsafe("INSERT INTO child VALUES (0,0,'other')"), /CHECK/);
		await assert.rejects(
			() =>
				Schema.run(db, 'sqlite', (schema) => {
					schema.table('child', (table) => {
						table.text('must_not_be_added');
						table.check('parent_id > 0');
					});
				}),
			/not supported/,
		);
		expect(sqlite.query('PRAGMA table_info(child)').all().length).toBe(3);
	} finally {
		sqlite.close();
	}
});
