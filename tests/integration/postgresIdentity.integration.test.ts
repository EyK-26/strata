import { expect, test } from 'bun:test';

import {
	freshDatabase,
	rollbackDatabase,
	runPendingMigrations,
} from '#core/database/migrations/runner';
import type { Migration, MigrationDatabase } from '#core/database/migrations/types';

import { withMigrationDatabase } from '../../src/bootstrap/databaseCommands';
import { createBunSqlPool } from '../../src/core/database/postgresNative';
import {
	assertPostgresRoleCannotBypassRls,
	ensurePostgresDatabaseAndAppRole,
	openPostgresAdminConnection,
} from '../../src/core/tenant/postgresAppRole';
import { withIsolatedPostgres } from '../helpers/isolatedPostgres';
import { inspectCurrentPostgresRole } from '../helpers/postgresAppRole';
import { withPostgresProvisioningFixture } from '../helpers/postgresProvisioningFixture';

test('administrative changes stay in the target database despite conflicting ambient PostgreSQL settings', () =>
	withIsolatedPostgres(
		(target) =>
			withIsolatedPostgres(async (other) => {
				const prior = process.env.PGDATABASE;

				process.env.PGDATABASE = other.name;
				const options = { runtimeUrl: target.url, migrationUrl: target.url, production: false };

				const observer = createBunSqlPool({ url: other.url });

				try {
					await observer.unsafe('CREATE TABLE guard (id int)');
					const admin = await openPostgresAdminConnection(options);

					try {
						expect((await admin.unsafe('SELECT current_database() AS name'))[0]).toEqual({
							name: target.name,
						});
						await admin.unsafe('CREATE TABLE guard (id int)');
					} finally {
						await admin.close?.();
					}
					const migration: Migration = {
						name: '001_identity',
						async up(db) {
							await db.unsafe('CREATE TABLE migrated(id int)');
						},
						async down(db) {
							await db.unsafe('DROP TABLE migrated');
						},
					};

					for (const operation of [
						runPendingMigrations,
						rollbackDatabase,
						runPendingMigrations,
						(db: MigrationDatabase, migrations: readonly Migration[]) =>
							freshDatabase(db, migrations, { environment: { APP_ENV: 'test' } }),
					]) {
						await withMigrationDatabase(
							{ url: target.url },
							async (db) => {
								expect((await db.unsafe('SELECT current_database() AS name'))[0]).toEqual({
									name: target.name,
								});
								await operation(db, [migration]);
							},
							{ environment: { MIGRATION_DATABASE_URL: other.url }, grantRuntimePrivileges: false },
						);
						expect(
							(await observer.unsafe("SELECT to_regclass('framework_migrations') AS name"))[0],
						).toEqual({ name: null });
					}
				} finally {
					if (prior === undefined) {
						delete process.env.PGDATABASE;
					} else {
						process.env.PGDATABASE = prior;
					}

					await observer.close();
				}
			}, 'ambient'),
		'identity',
	));

test('provisioning checks the intended target and startup rejects a runtime role owning an RLS table', () =>
	withPostgresProvisioningFixture(async (f) => {
		const migration = new URL(process.env.MIGRATION_DATABASE_URL ?? '');

		migration.pathname = `/${f.databases[0]}`;
		const runtime = new URL(migration);

		runtime.username = f.runtimeRole;
		runtime.password = f.password;
		const prior = process.env.PGDATABASE;

		try {
			process.env.PGDATABASE = f.databases[1];
			await f.admin.unsafe(
				'CREATE TABLE protected_table(id int); ALTER TABLE protected_table ENABLE ROW LEVEL SECURITY',
			);
			await ensurePostgresDatabaseAndAppRole({
				runtimeUrl: runtime.href,
				migrationUrl: migration.href,
				role: f.runtimeRole,
				password: f.password,
			});
			await withMigrationDatabase({ url: runtime.href }, async () => {}, {
				environment: { MIGRATION_DATABASE_URL: migration.href },
			});
			expect(await f.runtime.unsafe('SELECT * FROM protected_table')).toEqual([]);
			assertPostgresRoleCannotBypassRls(await inspectCurrentPostgresRole(f.runtime));
			await f.admin.unsafe(`ALTER TABLE protected_table OWNER TO ${f.runtimeRole}`);
			const role = await inspectCurrentPostgresRole(f.runtime);

			expect(() => assertPostgresRoleCannotBypassRls(role)).toThrow('owns RLS tables');
		} finally {
			if (prior === undefined) {
				delete process.env.PGDATABASE;
			} else {
				process.env.PGDATABASE = prior;
			}
		}
	}));

test('runtime membership in a protected table owner fails startup even without direct ownership', () =>
	withPostgresProvisioningFixture(async (f) => {
		await f.owner.unsafe(
			'CREATE TABLE membership_owned(id int); ALTER TABLE membership_owned ENABLE ROW LEVEL SECURITY',
		);
		const inspect = () => inspectCurrentPostgresRole(f.runtime);

		assertPostgresRoleCannotBypassRls(await inspect());
		await f.admin.unsafe(`GRANT ${f.ownerRole} TO ${f.runtimeRole}`);
		const member = await inspect();

		expect(member).toEqual({
			rolname: f.runtimeRole,
			rolsuper: false,
			rolbypassrls: false,
			owns_rls_tables: true,
			has_privileged_membership: false,
			can_create_temp: true,
		});
		expect(() => assertPostgresRoleCannotBypassRls(member)).toThrow('owns RLS tables');
		await f.admin.unsafe(`REVOKE ${f.ownerRole} FROM ${f.runtimeRole}`);
		assertPostgresRoleCannotBypassRls(await inspect());
	}));

for (const privilege of ['SUPERUSER', 'BYPASSRLS']) {
	test(`startup rejects direct and transitive membership in a ${privilege} role`, () =>
		withPostgresProvisioningFixture(async (f) => {
			const privileged = `${f.runtimeRole}_privileged`;

			await f.admin.unsafe(`CREATE ROLE ${privileged} NOLOGIN ${privilege}`);
			f.ownRole(privileged);
			const inspect = () => inspectCurrentPostgresRole(f.runtime);

			await f.admin.unsafe(`GRANT ${f.ownerRole} TO ${f.runtimeRole}`);
			assertPostgresRoleCannotBypassRls(await inspect());

			for (const member of [f.runtimeRole, f.ownerRole]) {
				await f.admin.unsafe(`GRANT ${privileged} TO ${member}`);
				const role = await inspect();

				expect(role).toEqual({
					rolname: f.runtimeRole,
					rolsuper: false,
					rolbypassrls: false,
					owns_rls_tables: false,
					has_privileged_membership: true,
					can_create_temp: true,
				});
				expect(() => assertPostgresRoleCannotBypassRls(role)).toThrow(
					'member of a privileged role',
				);
				await f.admin.unsafe(`REVOKE ${privileged} FROM ${member}`);
				assertPostgresRoleCannotBypassRls(await inspect());
			}
		}));
}
