import { describe, expect, test } from 'bun:test';

import { SQL } from 'bun';

import {
	assertOperationsDatabase,
	resolveOperationsDatabase,
} from '../../src/bootstrap/operationsDatabase.ts';
import { postgresUrlOptions } from '../../src/core/database/postgresNative';
import { quoteSqlLiteral } from '../../src/core/workspace/postgresAppRole.ts';
import { withPostgresProvisioningFixture } from '../helpers/postgresProvisioningFixture.ts';

const adminUrl = process.env.MIGRATION_DATABASE_URL;

const loopback =
	adminUrl && ['127.0.0.1', 'localhost', '[::1]'].includes(new URL(adminUrl).hostname);

describe.skipIf(!loopback)('operations database isolated PostgreSQL roles', () => {
	test('accepts a restricted BYPASSRLS role and rejects reachable administrative rights', async () => {
		await withPostgresProvisioningFixture(async (fixture) => {
			const role = fixture.ownerRole.replace('strata_perm_owner_', 'strata_operations_');

			await fixture.admin
				.unsafe(`CREATE ROLE ${role} LOGIN PASSWORD ${quoteSqlLiteral(fixture.password)}
				NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOINHERIT BYPASSRLS`);
			fixture.ownRole(role);

			const runtime = new URL(adminUrl ?? '');

			runtime.pathname = `/${fixture.databases[0]}`;
			runtime.username = fixture.runtimeRole;
			runtime.password = fixture.password;
			const operations = new URL(runtime);

			operations.username = role;
			const main = { url: runtime.href, connectionTimeout: 5 };

			const options = resolveOperationsDatabase(
				{
					OPERATIONS_DATABASE_URL: operations.href,
				},
				main,
				true,
			);

			if (!options) {
				throw new Error('Missing fixture operations connection.');
			}

			const prior = process.env.PGDATABASE;

			try {
				process.env.PGDATABASE = fixture.databases[1];
				await expect(assertOperationsDatabase(options)).resolves.toBeUndefined();
			} finally {
				if (prior === undefined) {
					delete process.env.PGDATABASE;
				} else {
					process.env.PGDATABASE = prior;
				}
			}
			await expect(assertOperationsDatabase(options, undefined, main)).resolves.toBeUndefined();

			await fixture.admin
				.unsafe(`CREATE TABLE public.workspaces (id integer PRIMARY KEY, slug text, status text NOT NULL DEFAULT 'active');
				GRANT SELECT (slug) ON public.workspaces TO ${role}`);
			await expect(assertOperationsDatabase(options, undefined, main)).rejects.toThrow(
				'the login cannot read public.workspaces (ERR_POSTGRES_SERVER_ERROR, SQLSTATE 42501)',
			);
			await fixture.admin.unsafe(`GRANT SELECT (id, status) ON public.workspaces TO ${role}`);
			await expect(assertOperationsDatabase(options, undefined, main)).resolves.toBeUndefined();

			await fixture.admin.unsafe(`GRANT ${role} TO ${fixture.runtimeRole}`);
			try {
				// The operations login itself is fine: the message names the runtime role.
				await expect(assertOperationsDatabase(options, undefined, main)).rejects.toThrow(
					`Operations database validation failed for OPERATIONS_DATABASE_URL login ${JSON.stringify(role)}: the runtime role ${JSON.stringify(fixture.runtimeRole)} does not exist or can assume another SUPERUSER, BYPASSRLS or CREATEROLE role; revoke that membership from the runtime role.`,
				);
			} finally {
				await fixture.admin.unsafe(`REVOKE ${role} FROM ${fixture.runtimeRole}`);
			}

			const wrongPassword = new URL(operations);

			wrongPassword.password = 'not-the-password';
			const refused = await assertOperationsDatabase({ url: wrongPassword.href })
				.then(() => undefined)
				.catch((error: unknown) => error);

			if (!(refused instanceof Error)) {
				throw new Error('A wrong password must fail the validation.');
			}

			expect(refused.message).toStartWith(
				`Operations database validation could not connect or query as OPERATIONS_DATABASE_URL login ${JSON.stringify(role)} (ERR_POSTGRES_SERVER_ERROR, SQLSTATE 28P01). `,
			);
			expect(refused.message).not.toContain('not-the-password');
			expect(String(refused.cause)).toContain('password authentication failed');

			await fixture.admin.unsafe(`ALTER ROLE ${role} CONNECTION LIMIT 0`);
			await expect(assertOperationsDatabase(options)).rejects.toThrow(
				`login ${JSON.stringify(role)} (ERR_POSTGRES_SERVER_ERROR, SQLSTATE 53300). PostgreSQL has no free connection. Lower DB_POOL_MAX or raise max_connections.`,
			);
			await fixture.admin.unsafe(`ALTER ROLE ${role} CONNECTION LIMIT -1`);

			await fixture.admin.unsafe(`CREATE SCHEMA unsafe_operations AUTHORIZATION ${role}`);
			await expect(assertOperationsDatabase(options)).rejects.toThrow('validation failed');
			await fixture.admin.unsafe('DROP SCHEMA unsafe_operations');
			await fixture.admin.unsafe(`CREATE TABLE unsafe_operations_table(id INTEGER);
				ALTER TABLE unsafe_operations_table OWNER TO ${role}`);
			await expect(assertOperationsDatabase(options)).rejects.toThrow('validation failed');
			await fixture.admin.unsafe('DROP TABLE unsafe_operations_table');

			const alternateRole = fixture.creatorRole.replace(
				'strata_perm_creator_',
				'strata_operations_alt_',
			);

			fixture.ownRole(alternateRole);
			await fixture.admin.unsafe(`CREATE ROLE ${alternateRole}
				LOGIN PASSWORD ${quoteSqlLiteral(fixture.password)}
				NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOINHERIT BYPASSRLS`);
			const alternateLogin = new URL(operations);

			alternateLogin.username = alternateRole;
			const alternateDatabase = new URL(operations);

			alternateDatabase.pathname = `/${fixture.databases[1]}`;
			for (const url of [alternateLogin.href, alternateDatabase.href]) {
				await expect(
					assertOperationsDatabase(
						options,
						() => {
							const sql = new SQL({ ...postgresUrlOptions(url), max: 1 });

							return {
								unsafe: (query, params) => sql.unsafe(query, params ?? []),
								close: () => sql.close(),
							};
						},
						main,
					),
				).rejects.toThrow('validation failed');
			}

			await fixture.admin.unsafe(`CREATE TABLE operations_visible (id integer PRIMARY KEY);
				INSERT INTO operations_visible VALUES (1);
				ALTER TABLE operations_visible ENABLE ROW LEVEL SECURITY;
				ALTER TABLE operations_visible FORCE ROW LEVEL SECURITY;
				GRANT SELECT ON operations_visible TO ${role}, ${fixture.runtimeRole}`);

			const connected = new SQL({ ...postgresUrlOptions(operations.href), max: 1 });

			try {
				expect(await fixture.runtime.unsafe('SELECT id FROM operations_visible')).toHaveLength(0);
				expect(await connected.unsafe('SELECT id FROM operations_visible')).toHaveLength(1);
			} finally {
				await connected.close();
			}

			for (const [attribute, reset] of [
				['NOBYPASSRLS', 'BYPASSRLS'],
				['SUPERUSER', 'NOSUPERUSER'],
				['CREATEDB', 'NOCREATEDB'],
				['CREATEROLE', 'NOCREATEROLE'],
				['REPLICATION', 'NOREPLICATION'],
			]) {
				await fixture.admin.unsafe(`ALTER ROLE ${role} ${attribute}`);
				await expect(assertOperationsDatabase(options)).rejects.toThrow('validation failed');
				await fixture.admin.unsafe(`ALTER ROLE ${role} ${reset}`);
			}

			// NOINHERIT does not prevent SET ROLE into a privileged membership.
			await fixture.admin.unsafe(`GRANT ${fixture.creatorRole} TO ${role}`);
			await expect(assertOperationsDatabase(options)).rejects.toThrow('validation failed');
			await fixture.admin.unsafe(`REVOKE ${fixture.creatorRole} FROM ${role}`);

			await fixture.admin.unsafe(`GRANT ${fixture.runtimeRole} TO ${role} WITH ADMIN OPTION`);
			await expect(assertOperationsDatabase(options)).rejects.toThrow('validation failed');
			await fixture.admin.unsafe(`REVOKE ADMIN OPTION FOR ${fixture.runtimeRole} FROM ${role}`);
			await expect(assertOperationsDatabase(options)).resolves.toBeUndefined();
			await fixture.admin.unsafe(`REVOKE ${fixture.runtimeRole} FROM ${role}`);

			await fixture.admin.unsafe(`GRANT pg_read_server_files TO ${role}`);
			await expect(assertOperationsDatabase(options)).rejects.toThrow('validation failed');
			await fixture.admin.unsafe(`REVOKE pg_read_server_files FROM ${role}`);

			await fixture.admin.unsafe(`ALTER DATABASE ${fixture.databases[0]} OWNER TO ${role}`);
			await expect(assertOperationsDatabase(options)).rejects.toThrow('validation failed');
			await fixture.admin.unsafe(
				`ALTER DATABASE ${fixture.databases[0]} OWNER TO ${fixture.ownerRole}`,
			);

			// The default native connection timeout is also exercised.
			await expect(
				assertOperationsDatabase({
					url: operations.href,
				}),
			).resolves.toBeUndefined();

			const deadline = Date.now() + 5_000;

			let remaining = -1;

			do {
				const sessions = await fixture.admin.unsafe<{ count: number }[]>(
					'SELECT count(*)::int AS count FROM pg_stat_activity WHERE usename=$1',
					[role],
				);

				remaining = sessions[0]?.count ?? -1;

				if (remaining !== 0) {
					await Bun.sleep(10);
				}
			} while (remaining !== 0 && Date.now() < deadline);

			expect(remaining).toBe(0);
		});
	});
});
