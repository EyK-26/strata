import { expect } from 'bun:test';

import {
	grantMigrationDatabaseRoles,
	provisionDatabaseRoles,
} from '../../src/bootstrap/databaseProvisioning';
import {
	ensureLocalPostgresOperationsRole,
	resolveLocalOperationsRole,
} from '../../src/bootstrap/postgresOperationsRole';
import {
	ensurePostgresDatabaseAndAppRole,
	grantPostgresAppRolePrivileges,
	openPostgresAdminConnection,
} from '../../src/core/tenant/postgresAppRole';
import { postgresAdminTest } from '../helpers/infrastructure';
import {
	postgresIdentity,
	withPostgresProvisioningFixture,
} from '../helpers/postgresProvisioningFixture';

function urls(fixture: {
	databases: readonly [string, string];
	runtimeRole: string;
	password: string;
}) {
	const migration = new URL(process.env.MIGRATION_DATABASE_URL ?? '');

	migration.pathname = `/${fixture.databases[0]}`;
	const runtime = new URL(migration);

	runtime.username = fixture.runtimeRole;
	runtime.password = fixture.password;
	const operations = new URL(runtime);

	operations.username = fixture.runtimeRole.replace('_app_', '_command_ops_');

	return { migration, runtime, operations };
}

postgresAdminTest(
	'database command provisioning owns both role paths and closes its privileged connection',
	async () => {
		await withPostgresProvisioningFixture(async (f) => {
			const { migration, runtime, operations } = urls(f);

			const role = decodeURIComponent(operations.username);

			f.ownRole(role);
			const options = resolveLocalOperationsRole({
				runtimeUrl: runtime.href,
				migrationUrl: migration.href,
				operationsUrl: operations.href,
			});

			const otherFixtureRoles = () =>
				f.admin.unsafe(
					'SELECT rolname,rolsuper,rolcreatedb,rolcreaterole,rolbypassrls,rolinherit,rolcanlogin FROM pg_roles WHERE rolname = ANY($1::text[]) ORDER BY rolname',
					[[f.ownerRole, f.creatorRole]],
				);

			const unchangedBefore = await otherFixtureRoles();

			// Simulate cluster activity between inspections without modifying a shared role.
			const parallelRole = `strata_peer_${f.runtimeRole.slice(-32)}_active`;

			f.ownRole(parallelRole);
			await f.admin.unsafe(`CREATE ROLE ${parallelRole} NOLOGIN`);

			await f.admin.unsafe('CREATE TABLE provisioned_items(id SERIAL PRIMARY KEY,value TEXT)');

			const runtimeOptions = {
				production: false,
				runtimeUrl: runtime.href,
				migrationUrl: migration.href,
				password: f.password,
			};

			const ensureRuntime = (input: Parameters<typeof ensurePostgresDatabaseAndAppRole>[0]) =>
				ensurePostgresDatabaseAndAppRole({ ...input, role: f.runtimeRole });

			await provisionDatabaseRoles(runtimeOptions, undefined, { ensureRuntime });
			expect(await f.admin.unsafe('SELECT rolname FROM pg_roles WHERE rolname=$1', [role])).toEqual(
				[],
			);
			// Use the production native connection opener, then repeat with a captured close receipt.
			await provisionDatabaseRoles(runtimeOptions, options, { ensureRuntime });

			let retained: Awaited<ReturnType<typeof openPostgresAdminConnection>> | undefined;

			await provisionDatabaseRoles(
				{
					production: false,
					runtimeUrl: runtime.href,
					migrationUrl: migration.href,
					password: f.password,
				},
				options,
				{
					ensureRuntime: (input) =>
						ensurePostgresDatabaseAndAppRole({ ...input, role: f.runtimeRole }),
					openAdmin: async (input) => {
						retained = await openPostgresAdminConnection(input);

						return retained;
					},
				},
			);
			expect(retained).toBeDefined();

			if (!retained) {
				throw new Error('Missing provisioning connection receipt.');
			}

			await expect(retained.unsafe('SELECT 1')).rejects.toThrow();
			expect((await postgresIdentity(f.runtime)).rolbypassrls).toBe(false);
			expect((await postgresIdentity(f.connection(role))).rolbypassrls).toBe(true);
			expect(await otherFixtureRoles()).toEqual(unchangedBefore);

			const failure = new Error('runtime provisioning refused');

			let opened = false;

			await expect(
				provisionDatabaseRoles(
					{
						production: false,
						runtimeUrl: runtime.href,
						migrationUrl: migration.href,
					},
					options,
					{
						ensureRuntime: async () => {
							throw failure;
						},
						openAdmin: async () => {
							opened = true;

							return openPostgresAdminConnection({
								production: false,
								runtimeUrl: runtime.href,
								migrationUrl: migration.href,
							});
						},
					},
				),
			).rejects.toBe(failure);
			expect(opened).toBe(false);

			// The same production orchestration closes admin on a real role-validation refusal.
			await f.admin.unsafe(`ALTER ROLE ${role} NOBYPASSRLS`);
			await expect(
				provisionDatabaseRoles(
					{
						production: false,
						runtimeUrl: runtime.href,
						migrationUrl: migration.href,
						password: f.password,
					},
					options,
					{
						ensureRuntime: (input) =>
							ensurePostgresDatabaseAndAppRole({ ...input, role: f.runtimeRole }),
						openAdmin: async (input) => {
							retained = await openPostgresAdminConnection(input);

							return retained;
						},
					},
				),
			).rejects.toThrow('Existing local operations role has unsafe attributes');
			await expect(retained.unsafe('SELECT 1')).rejects.toThrow();
			expect((await postgresIdentity(f.connection(role))).rolbypassrls).toBe(false);
			expect(await otherFixtureRoles()).toEqual(unchangedBefore);
		});
	},
	30_000,
);

postgresAdminTest(
	'migration role grants provision operations for current and future tables without granting shared roles',
	async () => {
		await withPostgresProvisioningFixture(async (f) => {
			const { migration, runtime, operations } = urls(f);

			const role = decodeURIComponent(operations.username);

			f.ownRole(role);
			await f.admin.unsafe(
				'CREATE TABLE existing_command_items(id SERIAL PRIMARY KEY,value TEXT); ALTER TABLE existing_command_items ENABLE ROW LEVEL SECURITY; ALTER TABLE existing_command_items FORCE ROW LEVEL SECURITY; CREATE POLICY command_items ON existing_command_items USING (true)',
			);
			const environment = {
				APP_ENV: 'local',
				TENANCY_DRIVER: 'rls',
				MIGRATION_DATABASE_URL: migration.href,
				OPERATIONS_DATABASE_URL: operations.href,
			};

			const native = {
				grantRuntime: (
					connection: Parameters<typeof grantPostgresAppRolePrivileges>[0],
					input: Parameters<typeof grantPostgresAppRolePrivileges>[1],
				) => grantPostgresAppRolePrivileges(connection, { ...input, role: f.runtimeRole }),
			};

			await grantMigrationDatabaseRoles(f.admin, runtime.href, environment, native);
			await grantMigrationDatabaseRoles(f.admin, runtime.href, environment, native);
			await f.admin.unsafe(
				'CREATE TABLE future_command_items(id SERIAL PRIMARY KEY,value TEXT); ALTER TABLE future_command_items ENABLE ROW LEVEL SECURITY; ALTER TABLE future_command_items FORCE ROW LEVEL SECURITY; CREATE POLICY command_items ON future_command_items USING (true)',
			);
			await expect(
				f.runtime.unsafe('SELECT value FROM future_command_items'),
			).rejects.toMatchObject({ errno: '42501' });
			await grantMigrationDatabaseRoles(f.admin, runtime.href, environment, native);
			const operationsSql = f.connection(role);

			for (const table of ['existing_command_items', 'future_command_items']) {
				await operationsSql.unsafe(`INSERT INTO ${table}(value) VALUES ('operations')`);
				await f.runtime.unsafe(`INSERT INTO ${table}(value) VALUES ('runtime')`);
				expect(await operationsSql.unsafe(`SELECT value FROM ${table} ORDER BY id`)).toEqual([
					{ value: 'operations' },
					{ value: 'runtime' },
				]);
				const grants = await f.admin.unsafe<{ role: string }[]>(
					`SELECT DISTINCT pg_get_userbyid(a.grantee) AS role
				FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a
				WHERE c.oid=$1::regclass AND a.grantee<>c.relowner ORDER BY role`,
					[table],
				);

				expect(grants.map((grant) => grant.role)).toEqual([f.runtimeRole, role].sort());
			}

			expect((await postgresIdentity(f.runtime)).rolbypassrls).toBe(false);
			expect((await postgresIdentity(operationsSql)).rolbypassrls).toBe(true);

			// Production grants do not create or promote local operations logins.
			const absent = role.replace('_command_ops_', '_external_ops_');

			f.ownRole(absent);
			const externalUrl = new URL(operations);

			externalUrl.username = absent;
			await grantMigrationDatabaseRoles(
				f.admin,
				runtime.href,
				{
					...environment,
					APP_ENV: 'production',
					OPERATIONS_DATABASE_URL: externalUrl.href,
				},
				native,
			);
			expect(
				await f.admin.unsafe('SELECT rolname FROM pg_roles WHERE rolname=$1', [absent]),
			).toEqual([]);
		});
	},
	30_000,
);

postgresAdminTest(
	'the operations live probe refuses a different connected role and closes it',
	async () => {
		await withPostgresProvisioningFixture(async (f) => {
			const { migration, runtime, operations } = urls(f);

			const role = decodeURIComponent(operations.username);

			f.ownRole(role);
			const options = resolveLocalOperationsRole({
				runtimeUrl: runtime.href,
				migrationUrl: migration.href,
				operationsUrl: operations.href,
			});

			await expect(
				ensureLocalPostgresOperationsRole(
					f.admin,
					{
						...options,
						url: runtime.href,
					},
					{ APP_ENV: 'local' },
				),
			).rejects.toThrow('did not authenticate the dedicated operations role');

			const deadline = Date.now() + 2_000;

			let connected = -1;

			do {
				const [active] = await f.admin.unsafe<{ count: number }[]>(
					'SELECT count(*)::int AS count FROM pg_stat_activity WHERE usename=$1 AND datname=current_database()',
					[f.runtimeRole],
				);

				connected = active?.count ?? -1;

				if (connected !== 0) {
					await Bun.sleep(10);
				}
			} while (connected !== 0 && Date.now() < deadline);

			expect(connected).toBe(0);
			expect((await postgresIdentity(f.runtime)).rolbypassrls).toBe(false);
			expect((await postgresIdentity(f.connection(role))).rolbypassrls).toBe(true);
		});
	},
	30_000,
);
