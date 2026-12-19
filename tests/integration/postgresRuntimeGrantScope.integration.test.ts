import { expect } from 'bun:test';
import { join } from 'node:path';

import type { SQL } from 'bun';

import {
	loadMigrationsFromDirectory,
	migrateDatabase,
} from '../../src/core/database/migrations/runner';
import type { Migration, MigrationDatabase } from '../../src/core/database/migrations/types';
import {
	grantPostgresAppRolePrivileges,
	POSTGRES_RLS_FRAMEWORK_TABLES,
	type PostgresRuntimeGrants,
} from '../../src/core/tenant/postgresAppRole';
import {
	generatedRuntimeGrants,
	withGeneratedStarterMigrations,
} from '../helpers/generatedStarterMigrations';
import { postgresAdminTest } from '../helpers/infrastructure';
import { withPostgresProvisioningFixture } from '../helpers/postgresProvisioningFixture';

const TABLE_PRIVILEGES = [
	'SELECT',
	'INSERT',
	'UPDATE',
	'DELETE',
	'TRUNCATE',
	'REFERENCES',
	'TRIGGER',
] as const;

function migrationDatabase(sql: SQL): MigrationDatabase {
	return {
		begin: (work) =>
			sql.begin(async (transaction) =>
				work({
					unsafe: async <T>(query: string, params: readonly unknown[] = []) =>
						transaction.unsafe<T[]>(query, [...params]),
				}),
			),
		async unsafe<T>(query: string, params: readonly unknown[] = []) {
			return sql.unsafe<T[]>(query, [...params]);
		},
	};
}

async function migrate(sql: SQL, migrations: readonly Migration[]) {
	await migrateDatabase(migrationDatabase(sql), [...migrations]);
}

type TableRow = { relname: string; forced: boolean; tenantOwned: boolean };

async function publicTables(sql: SQL): Promise<TableRow[]> {
	return sql.unsafe<TableRow[]>(`SELECT c.relname,
			(c.relrowsecurity AND c.relforcerowsecurity) AS forced,
			(c.relrowsecurity OR EXISTS (SELECT 1 FROM pg_policy p WHERE p.polrelid = c.oid)) AS "tenantOwned"
		FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
		WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') ORDER BY c.relname`);
}

/**
 * Tables the RLS grant renderer leaves to the application's own migrations: no framework
 * name, no declaration, no row security and no policy.
 */
function unmanaged(tables: readonly TableRow[], declared: PostgresRuntimeGrants = {}): string[] {
	return tables
		.filter(
			(table) =>
				!table.tenantOwned &&
				!Object.hasOwn(POSTGRES_RLS_FRAMEWORK_TABLES, table.relname) &&
				!Object.hasOwn(declared, table.relname),
		)
		.map((table) => table.relname);
}

/** The exact runtime ACL a framework, declared or forced-RLS table must carry after a grant. */
function expectedPrivileges(table: TableRow, declared: PostgresRuntimeGrants): string[] {
	const grants = { ...POSTGRES_RLS_FRAMEWORK_TABLES, ...declared };

	const grant = Object.hasOwn(grants, table.relname)
		? grants[table.relname]
		: { privileges: ['SELECT', 'INSERT', 'UPDATE', 'DELETE'], forced: true };

	if (!grant || (grant.forced && !table.forced)) {
		return [];
	}

	return [...grant.privileges];
}

async function tablePrivileges(sql: SQL, role: string, table: string): Promise<string[]> {
	const held: string[] = [];

	for (const privilege of TABLE_PRIVILEGES) {
		const [row] = await sql.unsafe<{ held: boolean }[]>(
			'SELECT has_table_privilege($1, $2, $3) AS held',
			[role, `public.${table}`, privilege],
		);

		if (row?.held) {
			held.push(privilege);
		}
	}

	return held;
}

async function ownedSequencePrivileges(sql: SQL, role: string, table: string) {
	return sql.unsafe<{ sequence: string; usage: boolean; select: boolean; update: boolean }[]>(
		`SELECT s.relname AS sequence,
			has_sequence_privilege($1, s.oid, 'USAGE') AS usage,
			has_sequence_privilege($1, s.oid, 'SELECT') AS select,
			has_sequence_privilege($1, s.oid, 'UPDATE') AS update
		FROM pg_depend d JOIN pg_class s ON s.oid = d.objid AND s.relkind = 'S'
		WHERE d.classid = 'pg_class'::regclass AND d.refclassid = 'pg_class'::regclass
			AND d.refobjid = $2::regclass AND d.deptype IN ('a', 'i')`,
		[role, `public.${table}`],
	);
}

postgresAdminTest(
	'RLS grants reset framework and tenant-owned tables and keep application grants across migrations',
	async () => {
		await withPostgresProvisioningFixture(async (f) => {
			const database = f.databases[0];

			const runtimeGrants = await withGeneratedStarterMigrations('rls', async (migrations, app) => {
				await migrate(f.admin, migrations);

				return generatedRuntimeGrants(app);
			});

			const reapply = (sharedRelations: readonly string[] = ['countries']) =>
				grantPostgresAppRolePrivileges(f.admin, {
					database,
					role: f.runtimeRole,
					rls: true,
					runtimeGrants,
					unisolatedTables: { exempt: sharedRelations },
				});

			// Broad grants, whatever their origin: every table and every future table.
			await f.admin.unsafe(`
				GRANT ALL ON ALL TABLES IN SCHEMA public TO ${f.runtimeRole};
				GRANT ALL ON ALL SEQUENCES IN SCHEMA public TO ${f.runtimeRole};
				ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO ${f.runtimeRole};
				ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON SEQUENCES TO ${f.runtimeRole};
			`);
			await reapply();

			const generated = await publicTables(f.admin);

			expect(unmanaged(generated, runtimeGrants)).toEqual([]);

			for (const table of generated) {
				expect({
					table: table.relname,
					privileges: await tablePrivileges(f.admin, f.runtimeRole, table.relname),
				}).toEqual({
					table: table.relname,
					privileges: expectedPrivileges(table, runtimeGrants),
				});

				const insert = expectedPrivileges(table, runtimeGrants).includes('INSERT');

				for (const sequence of await ownedSequencePrivileges(
					f.admin,
					f.runtimeRole,
					table.relname,
				)) {
					expect(sequence).toEqual({
						sequence: sequence.sequence,
						usage: insert,
						select: insert,
						update: false,
					});
				}
			}

			// The application's own migration: one shared lookup table with an explicit grant,
			// one without. Both are created after those broad default privileges.
			await f.admin.unsafe(`
				CREATE TABLE countries (id SERIAL PRIMARY KEY, code TEXT NOT NULL);
				INSERT INTO countries (code) VALUES ('NL');
				CREATE TABLE ledger_notes (id SERIAL PRIMARY KEY, body TEXT NOT NULL);
				INSERT INTO ledger_notes (body) VALUES ('private');
				GRANT SELECT ON countries TO ${f.runtimeRole};
				-- Privileges the runtime role never keeps, even on an application table.
				GRANT TRUNCATE, REFERENCES, TRIGGER ON countries TO ${f.runtimeRole};
				GRANT USAGE, UPDATE ON SEQUENCE countries_id_seq TO ${f.runtimeRole};
			`);
			await expect(reapply([])).rejects.toMatchObject({
				errno: 'P0001',
				message: expect.stringContaining(
					'countries (table without forced row-level security or explicit shared ownership)',
				),
			});
			expect(await tablePrivileges(f.admin, f.runtimeRole, 'countries')).toEqual([
				'SELECT',
				'TRUNCATE',
				'REFERENCES',
				'TRIGGER',
			]);
			await reapply();
			await reapply(); // Every migrate applies the grants again.

			expect(await tablePrivileges(f.admin, f.runtimeRole, 'countries')).toEqual(['SELECT']);
			expect([...(await ownedSequencePrivileges(f.admin, f.runtimeRole, 'countries'))]).toEqual([
				{ sequence: 'countries_id_seq', usage: true, select: false, update: false },
			]);
			expect(await tablePrivileges(f.admin, f.runtimeRole, 'ledger_notes')).toEqual([]);
			expect([...(await ownedSequencePrivileges(f.admin, f.runtimeRole, 'ledger_notes'))]).toEqual([
				{ sequence: 'ledger_notes_id_seq', usage: false, select: false, update: false },
			]);
			expect(await f.runtime.unsafe('SELECT code FROM countries')).toEqual([{ code: 'NL' }]);
			await expect(f.runtime.unsafe('SELECT body FROM ledger_notes')).rejects.toMatchObject({
				errno: '42501',
			});
			await expect(
				f.runtime.unsafe("INSERT INTO countries (code) VALUES ('BE')"),
			).rejects.toMatchObject({ errno: '42501' });
			expect(unmanaged(await publicTables(f.admin), runtimeGrants)).toEqual([
				'countries',
				'ledger_notes',
			]);
		});
	},
	60_000,
);

postgresAdminTest(
	'a tenant-owned table loses its runtime grants once it stops forcing RLS',
	async () => {
		await withPostgresProvisioningFixture(async (f) => {
			const database = f.databases[0];

			const reapply = () =>
				grantPostgresAppRolePrivileges(f.admin, {
					database,
					role: f.runtimeRole,
					rls: true,
					unisolatedTables: { exempt: ['countries'] },
				});

			const dml = ['SELECT', 'INSERT', 'UPDATE', 'DELETE'];

			const sequences = async (table: string) =>
				(await ownedSequencePrivileges(f.admin, f.runtimeRole, table)).map(
					({ usage, select, update }) => ({ usage, select, update }),
				);

			// Each table forces RLS, and its own migration also granted the runtime role directly.
			await f.admin.unsafe(`
				CREATE TABLE tenant_notes (id SERIAL PRIMARY KEY, body TEXT NOT NULL);
				ALTER TABLE tenant_notes ENABLE ROW LEVEL SECURITY;
				ALTER TABLE tenant_notes FORCE ROW LEVEL SECURITY;
				CREATE TABLE tenant_events (id SERIAL PRIMARY KEY, body TEXT NOT NULL);
				ALTER TABLE tenant_events ENABLE ROW LEVEL SECURITY;
				ALTER TABLE tenant_events FORCE ROW LEVEL SECURITY;
				CREATE POLICY tenant_events_all ON tenant_events USING (true) WITH CHECK (true);
				CREATE TABLE countries (id SERIAL PRIMARY KEY, code TEXT NOT NULL);
				GRANT SELECT, INSERT, UPDATE, DELETE ON tenant_notes, tenant_events, countries
					TO ${f.runtimeRole};
				GRANT USAGE, SELECT ON SEQUENCE tenant_notes_id_seq, tenant_events_id_seq
					TO ${f.runtimeRole};
			`);
			await reapply();

			for (const table of ['tenant_notes', 'tenant_events', 'countries']) {
				expect({ table, privileges: await tablePrivileges(f.admin, f.runtimeRole, table) }).toEqual(
					{ table, privileges: dml },
				);
			}

			expect(await sequences('tenant_notes')).toEqual([
				{ usage: true, select: true, update: false },
			]);

			// Row security still on but no longer forced, and no policy: relrowsecurity alone.
			// RLS turned off while its policy remains: the policy alone. A later migration that
			// grants again does not survive the next reapply either.
			await f.admin.unsafe(`
				ALTER TABLE tenant_notes NO FORCE ROW LEVEL SECURITY;
				ALTER TABLE tenant_events DISABLE ROW LEVEL SECURITY;
				GRANT SELECT ON tenant_events TO ${f.runtimeRole};
			`);
			await reapply();

			for (const table of ['tenant_notes', 'tenant_events']) {
				expect({ table, privileges: await tablePrivileges(f.admin, f.runtimeRole, table) }).toEqual(
					{ table, privileges: [] },
				);
				expect(await sequences(table)).toEqual([{ usage: false, select: false, update: false }]);
				await expect(f.runtime.unsafe(`SELECT body FROM ${table}`)).rejects.toMatchObject({
					errno: '42501',
				});
			}

			// A plain application table keeps the row grants its migration wrote.
			expect(await tablePrivileges(f.admin, f.runtimeRole, 'countries')).toEqual(dml);
			expect(unmanaged(await publicTables(f.admin))).toEqual(['countries']);

			// The operator restores FORCE; the next reapply restores access.
			await f.admin.unsafe(`
				ALTER TABLE tenant_notes FORCE ROW LEVEL SECURITY;
				ALTER TABLE tenant_events ENABLE ROW LEVEL SECURITY;
			`);
			await reapply();

			for (const table of ['tenant_notes', 'tenant_events']) {
				expect({ table, privileges: await tablePrivileges(f.admin, f.runtimeRole, table) }).toEqual(
					{ table, privileges: dml },
				);
			}

			expect(await f.runtime.unsafe('SELECT body FROM tenant_events')).toEqual([]);
		});
	},
	60_000,
);

postgresAdminTest(
	'every table of a generated none app and of the repository fixture has a known grant owner',
	async () => {
		await withPostgresProvisioningFixture(async (f) => {
			const administrator = new URL(process.env.MIGRATION_DATABASE_URL ?? '').username;

			const [none, fixture] = f.databases.map((database) => f.connection(administrator, database));

			if (!none || !fixture) {
				throw new Error('Two fixture databases are required.');
			}

			const declared = await withGeneratedStarterMigrations('rls', (_migrations, app) =>
				generatedRuntimeGrants(app),
			);

			await withGeneratedStarterMigrations('none', (migrations) => migrate(none, migrations));
			// Without RLS no table forces RLS: each table is a framework table, one the starter's
			// RLS profile declares, or one that profile isolates with forced RLS.
			expect(unmanaged(await publicTables(none), declared)).toEqual([
				'auth_passkey_challenges',
				'auth_passkeys',
				'users',
			]);

			await migrate(
				fixture,
				await loadMigrationsFromDirectory(join(import.meta.dir, '../../src/db/migrations')),
			);
			// The repository fixture's own (non-framework) tables without forced RLS.
			expect(unmanaged(await publicTables(fixture))).toEqual([
				'api_token',
				'oauth_identity',
				'organization_invitation',
				'organization_member',
				'password_reset_token',
				'stripe_webhook_event',
				'webhook_delivery',
			]);
		});
	},
	60_000,
);
