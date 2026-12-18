import { expect } from 'bun:test';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';

import type { SQL } from 'bun';

import { ensureDatabase, withMigrationDatabase } from '../../src/bootstrap/databaseCommands';
import { grantMigrationDatabaseRoles } from '../../src/bootstrap/databaseProvisioning';
import { runWithSqlDialect } from '../../src/core/database/dialect';
import { migrateDatabase } from '../../src/core/database/migrations/runner';
import type { Migration, MigrationDatabase } from '../../src/core/database/migrations/types';
import {
	generatedRuntimeGrants,
	importMigrationSources,
	withGeneratedStarterMigrations,
} from '../helpers/generatedStarterMigrations';
import { postgresAdminTest } from '../helpers/infrastructure';
import { withPostgresProvisioningFixture } from '../helpers/postgresProvisioningFixture';

function migrationDatabase(sql: SQL): MigrationDatabase {
	return {
		begin: (work) =>
			sql.begin(async (transaction) =>
				work({ unsafe: (query, params = []) => transaction.unsafe(query, [...params]) }),
			),
		unsafe: (query, params = []) => sql.unsafe(query, [...params]),
	};
}

function migrate(sql: SQL, migrations: readonly Migration[]) {
	return runWithSqlDialect('pgsql', () => migrateDatabase(migrationDatabase(sql), [...migrations]));
}

/** Migrations rendered by the starter before 7.0 (`3bb169af`), with every optional schema. */
async function previousRelease(): Promise<Migration[]> {
	const directory = join(import.meta.dir, '../fixtures/starter-3bb169af/rls');

	const files = (await readdir(directory)).filter((file) => file.endsWith('.ts.txt')).sort();

	return importMigrationSources(files.map((file) => join(directory, file)));
}

/**
 * Every privilege the runtime role holds on each public table and on the sequences its
 * columns own: `table privileges | sequence privileges`.
 */
async function runtimePrivileges(sql: SQL, role: string): Promise<Record<string, string>> {
	const rows = await sql.unsafe<{ relname: string; table: string; sequence: string }[]>(
		`SELECT c.relname,
			COALESCE((SELECT string_agg(p, ',' ORDER BY o) FROM unnest(
				ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER']
			) WITH ORDINALITY AS t(p, o) WHERE has_table_privilege($1, c.oid, p)), '') AS table,
			COALESCE((SELECT string_agg(s.relname || ':' || concat_ws(',',
				CASE WHEN has_sequence_privilege($1, s.oid, 'USAGE') THEN 'USAGE' END,
				CASE WHEN has_sequence_privilege($1, s.oid, 'SELECT') THEN 'SELECT' END,
				CASE WHEN has_sequence_privilege($1, s.oid, 'UPDATE') THEN 'UPDATE' END), ' ' ORDER BY s.relname)
				FROM pg_depend d JOIN pg_class s ON s.oid = d.objid AND s.relkind = 'S'
				WHERE d.classid = 'pg_class'::regclass AND d.refclassid = 'pg_class'::regclass
					AND d.refobjid = c.oid AND d.deptype IN ('a', 'i')), '') AS sequence
		FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
		WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') ORDER BY c.relname`,
		[role],
	);

	return Object.fromEntries(rows.map((row) => [row.relname, `${row.table} | ${row.sequence}`]));
}

const RLS_ENVIRONMENT = Object.freeze({ APP_ENV: 'test', TENANCY_DRIVER: 'rls' });

function runtimeUrl(role: string, database: string): string {
	return `postgresql://${role}:unused@localhost/${database}`;
}

/** The runtime role of a full-feature generated RLS app, after `migrate` applied its grants. */
const GENERATED_RLS_APP: Readonly<Record<string, string>> = Object.freeze({
	api_tokens: 'SELECT,INSERT,UPDATE,DELETE | api_tokens_id_seq:USAGE,SELECT',
	audit_log: 'SELECT,INSERT | audit_log_id_seq:USAGE,SELECT',
	auth_one_time_tokens: 'SELECT,INSERT,UPDATE,DELETE | auth_one_time_tokens_id_seq:USAGE,SELECT',
	auth_passkey_challenges: 'SELECT,INSERT,UPDATE,DELETE | ',
	auth_passkeys: 'SELECT,INSERT,UPDATE,DELETE | ',
	auth_saml_assertions: 'SELECT,INSERT,DELETE | ',
	failed_job: ' | failed_job_id_seq:',
	framework_migrations: 'SELECT | ',
	initial_admin_provisioning: ' | ',
	sessions: 'SELECT,INSERT,UPDATE,DELETE | ',
	strata_encryption_rotation: ' | ',
	strata_outbox_delivery: 'SELECT,INSERT | ',
	strata_outbox_event: 'SELECT,INSERT | ',
	stripe_webhook_event: 'INSERT | ',
	subscription: 'SELECT | subscription_id_seq:',
	tenant: ' | tenant_id_seq:',
	users: 'SELECT,INSERT,UPDATE,DELETE | users_id_seq:USAGE,SELECT',
	webhook_deliveries: 'INSERT | webhook_deliveries_id_seq:USAGE,SELECT',
	webhooks: 'SELECT | webhooks_id_seq:',
	workspace_memberships: 'SELECT,INSERT,UPDATE,DELETE | ',
});

/** The runtime role of a database migrated by the pre-7.0 starter (`3bb169af`). */
const PREVIOUS_RELEASE_RLS_APP: Readonly<Record<string, string>> = Object.freeze({
	api_tokens: 'SELECT,INSERT,UPDATE,DELETE | api_tokens_id_seq:USAGE,SELECT',
	audit_log: 'SELECT,INSERT | audit_log_id_seq:USAGE,SELECT',
	auth_one_time_tokens: 'SELECT,INSERT,UPDATE,DELETE | auth_one_time_tokens_id_seq:USAGE,SELECT',
	auth_passkey_challenges: 'SELECT,INSERT,UPDATE,DELETE | ',
	auth_passkeys: 'SELECT,INSERT,UPDATE,DELETE | ',
	auth_saml_assertions: 'SELECT,INSERT,DELETE | ',
	failed_job: ' | failed_job_id_seq:',
	framework_migrations: 'SELECT | ',
	initial_admin_provisioning: ' | ',
	sessions: 'SELECT,INSERT,UPDATE,DELETE | ',
	strata_outbox_delivery: 'SELECT,INSERT | ',
	strata_outbox_event: 'SELECT,INSERT | ',
	stripe_webhook_event: 'INSERT | ',
	subscription: ' | subscription_id_seq:',
	tenant: ' | tenant_id_seq:',
	users: 'SELECT,INSERT,UPDATE,DELETE | users_id_seq:USAGE,SELECT',
	webhook_deliveries: 'INSERT | webhook_deliveries_id_seq:USAGE,SELECT',
	webhooks: 'SELECT | webhooks_id_seq:',
	workspace_memberships: 'SELECT,INSERT,UPDATE,DELETE | ',
});

for (const declared of [true, false]) {
	// An app generated before runtime grants were declared passes none: the same privileges.
	postgresAdminTest(
		`a generated RLS app keeps its runtime privileges ${declared ? 'with its declared grants' : 'when its wrapper declares none'}`,
		async () => {
			await withPostgresProvisioningFixture(async (f) => {
				const database = f.databases[0];

				await withGeneratedStarterMigrations('rls', async (migrations, app) => {
					await migrate(f.admin, migrations);

					const runtimeGrants = declared ? await generatedRuntimeGrants(app) : undefined;

					await grantMigrationDatabaseRoles(
						f.admin,
						runtimeUrl(f.runtimeRole, database),
						RLS_ENVIRONMENT,
						{},
						runtimeGrants,
					);
					// Every migrate applies the grants again.
					await grantMigrationDatabaseRoles(
						f.admin,
						runtimeUrl(f.runtimeRole, database),
						RLS_ENVIRONMENT,
						{},
						runtimeGrants,
					);
				});

				expect(await runtimePrivileges(f.admin, f.runtimeRole)).toEqual(GENERATED_RLS_APP);
			});
		},
		60_000,
	);
}

postgresAdminTest(
	'a database migrated by the previous starter keeps its runtime privileges',
	async () => {
		await withPostgresProvisioningFixture(async (f) => {
			const database = f.databases[0];

			await migrate(f.connection(f.ownerRole, database), await previousRelease());
			await grantMigrationDatabaseRoles(
				f.admin,
				runtimeUrl(f.runtimeRole, database),
				RLS_ENVIRONMENT,
			);

			expect(await runtimePrivileges(f.admin, f.runtimeRole)).toEqual(PREVIOUS_RELEASE_RLS_APP);
		});
	},
	60_000,
);

postgresAdminTest(
	'provisioning and the migration command apply the runtime grants the application declares',
	async () => {
		await withPostgresProvisioningFixture(async (f) => {
			const migration = new URL(process.env.MIGRATION_DATABASE_URL ?? '');

			migration.pathname = `/${f.databases[0]}`;
			// Provisioning owns the application role (`strata_app`) and keeps its password.
			const runtime = new URL(process.env.APP_DATABASE_URL ?? '');

			runtime.pathname = `/${f.databases[0]}`;
			const role = decodeURIComponent(runtime.username);

			const operations = new URL(runtime);

			operations.username = f.runtimeRole.replace('_app_', '_grants_ops_');
			operations.password = f.password;
			f.ownRole(operations.username);

			// A forced-RLS table would receive full DML; the declaration narrows it to SELECT.
			const runtimeGrants = { ledger: { privileges: ['SELECT'], forced: true } } as const;

			const environment = {
				APP_ENV: 'test',
				TENANCY_DRIVER: 'rls',
				MIGRATION_DATABASE_URL: migration.href,
			};

			const provision = () =>
				ensureDatabase({
					driver: 'pgsql',
					runtimeUrl: runtime.href,
					migrationUrl: migration.href,
					operationsUrl: operations.href,
					password: decodeURIComponent(runtime.password),
					production: false,
					provision: true,
					rls: true,
					runtimeGrants,
				});

			await provision();
			await withMigrationDatabase(
				{ driver: 'pgsql', url: runtime.href },
				(db) =>
					db.unsafe(`CREATE TABLE ledger (id SERIAL PRIMARY KEY, body TEXT NOT NULL);
						ALTER TABLE ledger ENABLE ROW LEVEL SECURITY;
						ALTER TABLE ledger FORCE ROW LEVEL SECURITY;
						CREATE POLICY ledger_all ON ledger USING (true) WITH CHECK (true);`),
				{ environment, runtimeGrants },
			);

			expect((await runtimePrivileges(f.admin, role)).ledger).toBe('SELECT | ledger_id_seq:');

			// Provisioning an existing database applies the same declaration.
			await provision();
			expect((await runtimePrivileges(f.admin, role)).ledger).toBe('SELECT | ledger_id_seq:');

			// Undeclared, the table is tenant-owned and receives the default.
			await withMigrationDatabase({ driver: 'pgsql', url: runtime.href }, async () => {}, {
				environment,
			});
			expect((await runtimePrivileges(f.admin, role)).ledger).toBe(
				'SELECT,INSERT,UPDATE,DELETE | ledger_id_seq:USAGE,SELECT',
			);
		});
	},
	60_000,
);
