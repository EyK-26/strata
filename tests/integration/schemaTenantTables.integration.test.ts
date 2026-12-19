import { expect, test } from 'bun:test';

import { defineMigration } from '@getstrata/core/database/migrations';
import {
	freshDatabase,
	migrateDatabase,
	rollbackDatabase,
} from '@getstrata/core/database/migrations/runner';
import { RLS_HELPER_SQL } from '@getstrata/core/tenant/enableTenantRls';
import { SQL } from 'bun';

import { postgresUrlOptions } from '../../src/core/database/postgresNative';
import { withIsolatedPostgres } from '../helpers/isolatedPostgres';

/** The table `make:model -m --tenancy=rls` scaffolds, through the schema builder. */
const projects = defineMigration({
	name: 'create_projects',
	up(schema) {
		schema.create('projects', (table) => {
			table.id();
			table.foreignId('tenant_id', 'integer').constrained('tenant');
			table.string('name', 120);
			table.unique(['tenant_id', 'id'], 'projects_tenant_id_id_idx');
		});
		schema.enableTenantRls('projects');
	},
	down(schema, _db, context) {
		schema.dropIfEmpty('projects', context);
	},
});

/** A table without row security: its owner passes the emptiness check. */
const tags = defineMigration({
	name: 'create_tags',
	up(schema) {
		schema.create('tags', (table) => {
			table.id();
		});
	},
	down(schema, _db, context) {
		schema.dropIfEmpty('tags', context);
	},
});

/** Applied before `tags`, so a batch rollback runs its down after `tags`' down. */
const labels = defineMigration({
	name: 'create_labels',
	up(schema) {
		schema.create('labels', (table) => {
			table.id();
			table.foreignId('tenant_id', 'integer').constrained('tenant');
		});
		schema.enableTenantRls('labels');
	},
	async down(schema, db) {
		// A plain read under FORCE ROW LEVEL SECURITY: it fails if row security stayed off.
		await db.unsafe('SELECT id FROM labels');
		schema.drop('labels');
	},
});

async function tableExists(db: SQL): Promise<boolean> {
	const [row] = await db.unsafe<{ name: string | null }[]>(
		"SELECT to_regclass('projects')::text AS name",
	);

	return row?.name === 'projects';
}

test('a tenant table publishes under RLS and rolls back only while empty', () =>
	withIsolatedPostgres(async (database) => {
		const db = new SQL({ ...postgresUrlOptions(database.url), max: 1 });

		try {
			await db.unsafe(RLS_HELPER_SQL);
			await db.unsafe('CREATE TABLE tenant (id SERIAL PRIMARY KEY)');
			await db.unsafe('INSERT INTO tenant DEFAULT VALUES');
			await migrateDatabase(db, [projects]);
			expect(
				await db.unsafe(
					"SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE relname = 'projects'",
				),
			).toEqual([{ relrowsecurity: true, relforcerowsecurity: true }]);
			expect(
				await db.unsafe("SELECT polname FROM pg_policy WHERE polrelid = 'projects'::regclass"),
			).toEqual([{ polname: 'tenant_isolation' }]);

			// An empty table rolls back.
			await rollbackDatabase(db, [projects]);
			expect(await tableExists(db)).toBe(false);

			await migrateDatabase(db, [projects]);
			await db.unsafe("INSERT INTO projects (tenant_id, name) VALUES (1, 'kept')");
			await expect(rollbackDatabase(db, [projects])).rejects.toThrow(
				'Cannot roll back projects while it contains data.',
			);
			expect(await tableExists(db)).toBe(true);
			expect(await db.unsafe('SELECT name FROM projects')).toEqual([{ name: 'kept' }]);

			// migrate:fresh resets the whole database, rows included.
			await freshDatabase(
				db,
				[
					{
						name: 'tenant',
						async up(db) {
							await db.unsafe(RLS_HELPER_SQL);
							await db.unsafe('CREATE TABLE tenant (id SERIAL PRIMARY KEY)');
						},
						async down(db) {
							await db.unsafe('DROP TABLE tenant');
						},
					},
					projects,
				],
				{
					environment: { APP_ENV: 'test' },
				},
			);
			expect(await db.unsafe('SELECT name FROM projects')).toEqual([]);
		} finally {
			await db.close();
		}
	}, 'schema_tenant_tables'));

test('a migration role that row security applies to cannot roll back rows it cannot see', () =>
	withIsolatedPostgres(async (database) => {
		const admin = new SQL({ ...postgresUrlOptions(database.url), max: 1 });

		const role = `schema_rls_${crypto.randomUUID().replaceAll('-', '').slice(0, 20)}`;

		const password = crypto.randomUUID();

		const url = new URL(database.url);

		url.username = role;
		url.password = password;
		const owner = new SQL({ ...postgresUrlOptions(url.href), max: 1 });

		try {
			await admin.unsafe(
				`CREATE ROLE ${role} LOGIN NOSUPERUSER NOBYPASSRLS PASSWORD '${password}'`,
			);
			await admin.unsafe(RLS_HELPER_SQL);
			await admin.unsafe('CREATE TABLE tenant (id SERIAL PRIMARY KEY)');
			await admin.unsafe('INSERT INTO tenant DEFAULT VALUES');
			await admin.unsafe(`GRANT CREATE, USAGE ON SCHEMA public TO ${role}`);
			await admin.unsafe(`GRANT CONNECT ON DATABASE "${database.name}" TO ${role}`);
			await admin.unsafe(`GRANT REFERENCES ON tenant TO ${role}`);
			await migrateDatabase(owner, [projects]);
			// The owner is subject to FORCE ROW LEVEL SECURITY: it writes inside tenant 1 only.
			await owner.begin(async (tx) => {
				await tx.unsafe("SELECT set_config('app.tenant_id', '1', true)");
				await tx.unsafe("INSERT INTO projects (tenant_id, name) VALUES (1, 'hidden')");
			});
			expect(await owner.unsafe('SELECT id FROM projects')).toEqual([]);
			await expect(rollbackDatabase(owner, [projects])).rejects.toThrow('row-level security');
			expect(await tableExists(admin)).toBe(true);
			expect(await admin.unsafe('SELECT name FROM projects')).toEqual([{ name: 'hidden' }]);

			// Row security is back on after the check: a later down in the same transaction
			// reads a forced table through its policy.
			await migrateDatabase(owner, [labels, tags]);
			expect(await rollbackDatabase(owner, [labels, tags])).toBe(2);
			expect(
				await admin.unsafe(
					"SELECT to_regclass('labels')::text AS labels, to_regclass('tags')::text AS tags",
				),
			).toEqual([{ labels: null, tags: null }]);
		} finally {
			await owner.close();
			await admin.unsafe(`DROP OWNED BY ${role}`);
			await admin.unsafe(`DROP ROLE ${role}`);
			await admin.close();
		}
	}, 'schema_tenant_owner'));
