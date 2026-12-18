import { expect } from 'bun:test';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';

import type { SQL } from 'bun';

import { runWithSqlDialect } from '../../src/core/database/dialect';
import { migrateDatabase } from '../../src/core/database/migrations/runner';
import type { Migration, MigrationDatabase } from '../../src/core/database/migrations/types';
import { grantPostgresAppRolePrivileges } from '../../src/core/tenant/postgresAppRole';
import {
	importMigrationSources,
	withGeneratedStarterMigrations,
} from '../helpers/generatedStarterMigrations';
import { postgresAdminTest } from '../helpers/infrastructure';
import { withPostgresProvisioningFixture } from '../helpers/postgresProvisioningFixture';

const UPGRADE = '0012_upgrade_credential_integrity';

const LOOKUP = '0013_user_email_lookup';

/** Migrations rendered by the starter before 7.0 (`3bb169af`), with every optional schema. */
async function previousRelease(tenancy: 'rls' | 'none'): Promise<Migration[]> {
	const directory = join(import.meta.dir, '../fixtures/starter-3bb169af', tenancy);

	const files = (await readdir(directory)).filter((file) => file.endsWith('.ts.txt')).sort();

	return importMigrationSources(files.map((file) => join(directory, file)));
}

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

/** Schema facts that 0001 and the upgrade both define, independent of creation order. */
async function schemaSnapshot(sql: SQL) {
	const queries = {
		columns: `SELECT table_name || '.' || column_name || ' ' || data_type || ' ' || is_nullable || ' ' || COALESCE(column_default, '') AS fact
			FROM information_schema.columns WHERE table_schema = 'public'`,
		constraints: `SELECT conrelid::regclass || ' ' || conname || ' ' || pg_get_constraintdef(oid) AS fact
			FROM pg_constraint WHERE connamespace = 'public'::regnamespace`,
		indexes: `SELECT indexdef AS fact FROM pg_indexes WHERE schemaname = 'public'`,
		policies: `SELECT tablename || ' ' || policyname || ' ' || cmd || ' ' || COALESCE(qual, '') || ' ' || COALESCE(with_check, '') AS fact
			FROM pg_policies WHERE schemaname = 'public'`,
		triggers: `SELECT pg_get_triggerdef(oid) AS fact FROM pg_trigger WHERE NOT tgisinternal`,
		security: `SELECT relname || ' ' || relrowsecurity || ' ' || relforcerowsecurity AS fact
			FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind = 'r'`,
		functions: `SELECT proname || ' ' || md5(prosrc) AS fact FROM pg_proc WHERE pronamespace = 'public'::regnamespace`,
	};

	const snapshot: Record<string, string[]> = {};

	for (const [name, query] of Object.entries(queries)) {
		const rows = await sql.unsafe<{ fact: string }[]>(query);

		snapshot[name] = rows.map((row) => row.fact).sort();
	}

	return snapshot;
}

/** Rows and sequence positions, which a no-op migration must leave alone too. */
async function dataState(sql: SQL) {
	return {
		sequences: (
			await sql.unsafe<{ fact: string }[]>(
				`SELECT sequencename || ' ' || COALESCE(last_value::text, 'unused') AS fact
					FROM pg_sequences WHERE schemaname = 'public'`,
			)
		)
			.map((row) => row.fact)
			.sort(),
		tenants: [...(await sql.unsafe('SELECT id, slug FROM tenant ORDER BY id'))],
	};
}

async function sqlState(work: Promise<unknown>): Promise<string> {
	try {
		await work;
	} catch (error) {
		return String(Reflect.get(Object(error), 'errno') ?? error);
	}

	return 'resolved';
}

for (const tenancy of ['rls', 'none'] as const) {
	postgresAdminTest(
		`a ${tenancy} database from the previous starter upgrades to the current credential schema`,
		async () => {
			await withPostgresProvisioningFixture(async (f) => {
				const administrator = new URL(process.env.MIGRATION_DATABASE_URL ?? '').username;

				const [upgradedName, freshName] = f.databases;

				const upgraded = f.connection(administrator, upgradedName);

				const fresh = f.connection(administrator, freshName);

				// Migrations run as the database owner, which forced RLS also filters.
				const owner = f.connection(f.ownerRole, upgradedName);

				await migrate(owner, await previousRelease(tenancy));
				const tokenTenant = tenancy === 'rls' ? 'tenant_id,' : '';

				await upgraded.unsafe(`
					INSERT INTO tenant (id, slug) SELECT id, 'tenant-' || id FROM generate_series(1, 200) id;
					SELECT setval('tenant_id_seq', 200);
					INSERT INTO users (id, name, email, password, tenant_id)
						SELECT id, 'User', 'user-' || id || '@example.test', 'fixture', 1 + id % 200
						FROM generate_series(1, 4000) id;
					SELECT setval('users_id_seq', 4000);
					INSERT INTO sessions (id, user_id) SELECT 'session-' || id, id FROM users;
					INSERT INTO auth_one_time_tokens (purpose, user_id, token_hash)
						SELECT 'reset', id, 'reset-' || id FROM users;
					INSERT INTO api_tokens (${tokenTenant} user_id, name, token_hash)
						SELECT ${tenancy === 'rls' ? 'tenant_id,' : ''} id, 'cli', 'api-' || id FROM users;
					-- Credentials of a user deleted before the foreign keys existed.
					INSERT INTO sessions (id, user_id) VALUES ('orphan', 9999);
					INSERT INTO auth_one_time_tokens (purpose, user_id, token_hash) VALUES ('reset', 9999, 'orphan');
				`);

				if (tenancy === 'none') {
					// RLS tokens already reference the workspace membership, which users cascade to.
					await upgraded.unsafe(
						"INSERT INTO api_tokens (user_id, name, token_hash) VALUES (9999, 'cli', 'orphan')",
					);
				}

				await withGeneratedStarterMigrations(tenancy, async (current) => {
					expect(current.map((migration) => migration.name)).toContain(UPGRADE);
					await migrate(owner, current);
					await grantPostgresAppRolePrivileges(upgraded, {
						database: upgradedName,
						role: f.runtimeRole,
						rls: tenancy === 'rls',
					});

					// A newly generated app: 0012 changes nothing after the current 0001.
					await migrate(
						fresh,
						current.filter((migration) => migration.name !== UPGRADE),
					);
					const before = await schemaSnapshot(fresh);

					const data = await dataState(fresh);

					await migrate(fresh, current);
					expect(await schemaSnapshot(fresh)).toEqual(before);
					expect(await dataState(fresh)).toEqual(data);
					// The upgraded database now has the schema a new app gets.
					expect(await schemaSnapshot(upgraded)).toEqual(before);
				});

				for (const table of ['sessions', 'auth_one_time_tokens', 'api_tokens']) {
					expect(
						await upgraded.unsafe(
							`SELECT count(*)::int AS count FROM ${table} WHERE user_id = 9999`,
						),
					).toEqual([{ count: 0 }]);
					expect(await upgraded.unsafe(`SELECT count(*)::int AS count FROM ${table}`)).toEqual([
						{ count: 4000 },
					]);
				}

				// Foreign keys are enforced: no orphan credential, no user without a workspace.
				for (const query of [
					"INSERT INTO sessions (id, user_id) VALUES ('missing', 9999)",
					"INSERT INTO auth_one_time_tokens (purpose, user_id, token_hash) VALUES ('reset', 9999, 'missing')",
					`INSERT INTO api_tokens (${tokenTenant} user_id, name, token_hash) VALUES (${tenancy === 'rls' ? '1,' : ''} 9999, 'cli', 'missing')`,
					"INSERT INTO users (name, email, email_lookup, password, tenant_id) VALUES ('Nobody', 'nobody@example.test', 'nobody@example.test', 'fixture', 999)",
				]) {
					expect({ query, state: await sqlState(upgraded.unsafe(query)) }).toEqual({
						query,
						state: '23503',
					});
				}

				expect(
					await sqlState(
						upgraded.unsafe(
							"INSERT INTO users (name, email, email_lookup, password) VALUES ('Nobody', 'nobody@example.test', 'nobody@example.test', 'fixture')",
						),
					),
				).toBe('23502');
				// Every earlier account is found by its normalized address and keeps its creation time.
				expect(
					await upgraded.unsafe(
						`SELECT count(*)::int AS count FROM users
							WHERE email_lookup = email AND updated_at = created_at`,
					),
				).toEqual([{ count: 4000 }]);
				await upgraded.unsafe('DELETE FROM users WHERE id = 1');
				for (const table of ['sessions', 'auth_one_time_tokens', 'api_tokens']) {
					expect(
						await upgraded.unsafe(`SELECT count(*)::int AS count FROM ${table} WHERE user_id = 1`),
					).toEqual([{ count: 0 }]);
				}

				if (tenancy === 'rls') {
					await upgraded.unsafe('ANALYZE users; ANALYZE sessions; ANALYZE auth_one_time_tokens');
					await f.runtime.begin(async (tx) => {
						await tx.unsafe("SELECT set_config('app.tenant_id', '7', true)");
						const [role] = await tx.unsafe<{ rolsuper: boolean; rolbypassrls: boolean }[]>(
							'SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user',
						);

						expect(role).toEqual({ rolsuper: false, rolbypassrls: false });
						for (const table of ['sessions', 'auth_one_time_tokens']) {
							const plan = await tx.unsafe<{ 'QUERY PLAN': string }[]>(
								`EXPLAIN (COSTS OFF) SELECT id FROM ${table}`,
							);

							expect(plan.map((row) => row['QUERY PLAN']).join('\n')).toContain(
								`idx_${table}_owner_tenant`,
							);
							expect(await tx.unsafe(`SELECT count(*)::int AS count FROM ${table}`)).toEqual([
								{ count: 20 },
							]);
						}
					});
				}
			});
		},
		120_000,
	);
}

postgresAdminTest(
	'the credential upgrade stops on users whose workspace is missing and changes nothing',
	async () => {
		await withPostgresProvisioningFixture(async (f) => {
			const administrator = new URL(process.env.MIGRATION_DATABASE_URL ?? '').username;

			const admin = f.connection(administrator, f.databases[0]);

			const owner = f.connection(f.ownerRole, f.databases[0]);

			await migrate(owner, await previousRelease('rls'));
			await admin.unsafe(`
				INSERT INTO tenant (id, slug) VALUES (1, 'default'), (77, 'removed');
				INSERT INTO users (id, name, email, password, tenant_id) VALUES
					(1, 'Home', 'home@example.test', 'fixture', 1),
					(2, 'Lost', 'lost@example.test', 'fixture', 77);
				INSERT INTO sessions (id, user_id) VALUES ('lost', 2), ('orphan', 9999);
				-- The previous schema let a workspace go while its users still named it home.
				DELETE FROM tenant WHERE id = 77;
			`);
			const before = await schemaSnapshot(admin);

			await withGeneratedStarterMigrations('rls', async (current) => {
				const failure = await migrate(owner, current).then(
					() => null,
					(error: unknown) => error,
				);

				if (!(failure instanceof Error)) {
					throw new Error('The upgrade must fail.');
				}

				expect(failure.message).toBe(
					`Migration ${UPGRADE} failed during up. PostgreSQL P0001: ${UPGRADE}: 1 users have a tenant_id without a tenant row. Create those tenants or move the users to an existing tenant, then migrate again.`,
				);
				expect(String(failure.cause)).toContain(
					`${UPGRADE}: 1 users have a tenant_id without a tenant row. Create those tenants or move the users to an existing tenant, then migrate again.`,
				);
			});
			const pending = await admin.unsafe<{ name: string }[]>(
				`SELECT name FROM framework_migrations WHERE name = '${UPGRADE}'`,
			);

			expect([...pending]).toEqual([]);
			expect(await admin.unsafe('SELECT id, tenant_id FROM users ORDER BY id')).toEqual([
				{ id: 1, tenant_id: 1 },
				{ id: 2, tenant_id: 77 },
			]);
			expect(await admin.unsafe('SELECT id FROM sessions ORDER BY id')).toEqual([
				{ id: 'lost' },
				{ id: 'orphan' },
			]);
			const after = await schemaSnapshot(admin);

			// Migrations before the upgrade apply; the upgrade itself rolls back entirely.
			expect(after.security).toEqual(before.security);
			expect(after.policies).toEqual(before.policies);
			expect(after.triggers).toEqual(before.triggers);
		});
	},
	120_000,
);

postgresAdminTest(
	'the email lookup upgrade stops on rows that cannot get a distinct lookup and changes nothing',
	async () => {
		await withPostgresProvisioningFixture(async (f) => {
			const administrator = new URL(process.env.MIGRATION_DATABASE_URL ?? '').username;

			const cases = [
				{
					// Addresses stored before the starter normalized them.
					rows: "('Upper', 'Shared@Example.test'), ('Lower', 'shared@example.test')",
					reason:
						'1 email addresses belong to more than one user once case and surrounding spaces are ignored.',
				},
				{
					// Ciphertext the upgrade cannot turn into a lookup value.
					rows: "('Sealed', 'enc:v2:old:ciphertext')",
					reason: '1 users store an encrypted email without a lookup value.',
				},
			];

			for (const [index, { rows, reason }] of cases.entries()) {
				const database = f.databases[index] ?? '';

				const admin = f.connection(administrator, database);

				const owner = f.connection(f.ownerRole, database);

				await migrate(owner, await previousRelease('none'));
				await admin.unsafe(`INSERT INTO users (name, email, password)
					SELECT name, email, 'fixture' FROM (VALUES ${rows}) AS fixture (name, email)`);
				const before = await schemaSnapshot(admin);

				await withGeneratedStarterMigrations('none', async (current) => {
					const failure = await migrate(owner, current).then(
						() => null,
						(error: unknown) => error,
					);

					if (!(failure instanceof Error)) {
						throw new Error('The upgrade must fail.');
					}

					// The message names the PostgreSQL reason, as the tenant upgrade above does.
					expect(failure.message).toStartWith(
						`Migration ${LOOKUP} failed during up. PostgreSQL P0001: ${LOOKUP}: ${reason}`,
					);
					expect(String(failure.cause)).toContain(`${LOOKUP}: ${reason}`);
				});
				const added = (snapshot: Record<string, string[]>) =>
					(snapshot.columns ?? []).filter((fact) =>
						/^users\.(email_lookup|updated_at) /.test(fact),
					);

				// The credential upgrade before it applies; the lookup upgrade rolls back entirely.
				expect(added(before)).toEqual([]);
				expect(added(await schemaSnapshot(admin))).toEqual([]);
				const recorded = await admin.unsafe<{ name: string }[]>(
					`SELECT name FROM framework_migrations WHERE name = '${LOOKUP}'`,
				);

				expect([...recorded]).toEqual([]);
			}
		});
	},
	120_000,
);
