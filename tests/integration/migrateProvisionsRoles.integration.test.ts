import { expect } from 'bun:test';
import { join } from 'node:path';

import { environmentProvisioning } from '../../src/bootstrap/application/database.ts';
import { composeMigrationCommands } from '../../src/bootstrap/migrationCommands.ts';
import { postgresAdminTest } from '../helpers/infrastructure.ts';
import { withPostgresProvisioningFixture } from '../helpers/postgresProvisioningFixture.ts';

const NO_MIGRATIONS = join(import.meta.dir, 'no-such-migrations');

for (const tenancy of ['none', 'rls'] as const) {
	postgresAdminTest(
		`strata migrate provisions the roles of a ${tenancy} application outside production`,
		async () => {
			await withPostgresProvisioningFixture(async (f) => {
				const appRole = f.runtimeRole.replace('_app_', '_migrate_app_');

				const operationsRole = f.runtimeRole.replace('_app_', '_migrate_ops_');

				const administrator = f.runtimeRole.replace('_app_', '_migrate_admin_');

				for (const role of [appRole, operationsRole, administrator]) {
					f.ownRole(role);
				}

				// A login of its own: production refuses the local server's placeholder password.
				await f.admin.unsafe(
					`CREATE ROLE "${administrator}" SUPERUSER LOGIN PASSWORD '${f.password}'`,
				);

				const environment = {
					APP_ENV: 'local',
					MIGRATION_DATABASE_URL: f.connectionUrl(administrator),
					DATABASE_URL: f.connectionUrl(appRole),
					...(tenancy === 'rls'
						? { OPERATIONS_DATABASE_URL: f.connectionUrl(operationsRole) }
						: {}),
				};

				const { commands } = composeMigrationCommands({
					directory: NO_MIGRATIONS,
					allowMissingDirectory: true,
					tenancy,
					ensureDatabase: environmentProvisioning(tenancy),
					database: (selected) => ({ url: selected.DATABASE_URL ?? '' }),
				});

				const roles = () =>
					f.admin.unsafe(
						'SELECT rolname, rolsuper, rolbypassrls, rolcreatedb, rolcreaterole FROM pg_roles WHERE rolname IN ($1, $2) ORDER BY rolname',
						[appRole, operationsRole],
					);

				// Production applies migrations as roles that exist; it creates none.
				await expect(
					commands.migrate({ ...environment, APP_ENV: 'production' }, { log: () => {} }),
				).rejects.toThrow(appRole);
				expect([...(await roles())]).toEqual([]);

				await commands.migrate(environment, { log: () => {} });

				const restricted = {
					rolname: appRole,
					rolsuper: false,
					rolbypassrls: false,
					rolcreatedb: false,
					rolcreaterole: false,
				};

				expect([...(await roles())]).toEqual(
					tenancy === 'rls'
						? [restricted, { ...restricted, rolname: operationsRole, rolbypassrls: true }]
						: [restricted],
				);

				await f.admin.unsafe('CREATE TABLE migrate_items (id int)');
				await commands.migrate(environment, { log: () => {} });
				await f.admin.unsafe(`GRANT TRUNCATE ON migrate_items TO "${appRole}"`);
				await commands.migrate(environment, { log: () => {} });

				const [granted] = await f.admin.unsafe(
					"SELECT has_table_privilege($1, 'migrate_items', 'TRUNCATE') AS truncate",
					[appRole],
				);

				expect(granted).toEqual({ truncate: false });
			});
		},
		60_000,
	);
}
