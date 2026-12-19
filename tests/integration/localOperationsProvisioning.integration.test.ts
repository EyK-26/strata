import { expect, test } from 'bun:test';

import {
	ensureLocalPostgresOperationsRole,
	resolveLocalOperationsRole,
} from '../../src/bootstrap/postgresOperationsRole.ts';
import { ensurePostgresAppRole } from '../../src/core/tenant/postgresAppRole.ts';
import {
	capturePostgresFailure,
	postgresIdentity,
	withPostgresProvisioningFixture,
} from '../helpers/postgresProvisioningFixture.ts';

const postgresTest = test.skipIf(!process.env.MIGRATION_DATABASE_URL);

postgresTest(
	'local operations isolate runtime, schema and cross-database privileges',
	async () => {
		await withPostgresProvisioningFixture(async (f) => {
			const role = f.runtimeRole.replace('_app_', '_operations_');

			f.ownRole(role);
			const runtimeUrl = new URL(process.env.MIGRATION_DATABASE_URL ?? '');

			runtimeUrl.pathname = `/${f.databases[0]}`;
			runtimeUrl.username = f.runtimeRole;
			runtimeUrl.password = f.password;
			const operationsUrl = new URL(runtimeUrl);

			operationsUrl.username = role;
			const migrationUrl = new URL(process.env.MIGRATION_DATABASE_URL ?? '');

			migrationUrl.pathname = runtimeUrl.pathname;
			const options = resolveLocalOperationsRole({
				runtimeUrl: runtimeUrl.href,
				operationsUrl: operationsUrl.href,
				migrationUrl: migrationUrl.href,
			});

			await ensurePostgresAppRole(f.admin, {
				database: f.databases[0],
				role: f.runtimeRole,
				password: f.password,
			});
			await f.admin.unsafe(`
			CREATE TABLE scoped_items(id SERIAL PRIMARY KEY, tenant_id INTEGER NOT NULL, value TEXT);
			INSERT INTO scoped_items(tenant_id,value) VALUES(1,'one'),(2,'two');
			ALTER TABLE scoped_items ENABLE ROW LEVEL SECURITY;
			ALTER TABLE scoped_items FORCE ROW LEVEL SECURITY;
			CREATE POLICY tenant_only ON scoped_items
				USING(tenant_id = current_setting('fixture.tenant',true)::INTEGER)
				WITH CHECK(tenant_id = current_setting('fixture.tenant',true)::INTEGER);
		`);
			const beforeMigration = resolveLocalOperationsRole({
				runtimeUrl: runtimeUrl.href,
				operationsUrl: operationsUrl.href,
				migrationUrl: migrationUrl.href,
				beforeMigration: true,
			});

			await ensureLocalPostgresOperationsRole(f.admin, beforeMigration, { APP_ENV: 'local' });
			await expect(
				f.connection(role).unsafe('SELECT value FROM scoped_items'),
			).rejects.toMatchObject({
				errno: '42501',
			});
			await ensureLocalPostgresOperationsRole(f.admin, options, { APP_ENV: 'local' });
			await ensureLocalPostgresOperationsRole(f.admin, options, { APP_ENV: 'local' });
			const operations = f.connection(role);

			const identity = await postgresIdentity(operations);

			expect(identity.current_user).toBe(role);
			expect(identity.rolsuper).toBe(false);
			expect(identity.rolbypassrls).toBe(true);
			expect(identity.rolcreatedb).toBe(false);
			expect(identity.rolcreaterole).toBe(false);
			expect(identity.rolinherit).toBe(false);
			expect(identity.schema_create).toBe(false);
			expect(identity.catalog_update).toBe(false);
			expect((await postgresIdentity(f.runtime)).rolbypassrls).toBe(false);
			expect(await f.runtime.unsafe('SELECT value FROM scoped_items')).toEqual([]);
			await f.runtime.begin(async (tx) => {
				await tx.unsafe("SELECT set_config('fixture.tenant','1',true)");
				expect(await tx.unsafe('SELECT value FROM scoped_items')).toEqual([{ value: 'one' }]);
			});
			expect(await operations.unsafe('SELECT value FROM scoped_items ORDER BY id')).toEqual([
				{ value: 'one' },
				{ value: 'two' },
			]);
			await operations.unsafe(
				`UPDATE scoped_items SET value='updated-two' WHERE tenant_id=2;
      INSERT INTO scoped_items(tenant_id,value) VALUES(3,'three')`,
			);
			await f.admin.unsafe('CREATE TABLE future_items(id SERIAL PRIMARY KEY, value TEXT)');
			await operations.unsafe("INSERT INTO future_items(value) VALUES('future')");
			expect(await operations.unsafe('SELECT value FROM future_items')).toEqual([
				{ value: 'future' },
			]);
			expect(await operations.unsafe('DELETE FROM future_items RETURNING value')).toEqual([
				{ value: 'future' },
			]);

			for (const text of [
				'CREATE TABLE forbidden_operations(id INTEGER)',
				'TRUNCATE scoped_items',
				"SELECT setval('scoped_items_id_seq',100)",
				'ALTER TABLE scoped_items ADD COLUMN forbidden INTEGER',
				`SET ROLE ${f.runtimeRole}`,
				`ALTER ROLE ${role} SUPERUSER`,
			]) {
				expect(await capturePostgresFailure(() => operations.unsafe(text))).toBe('42501');
			}

			expect(await capturePostgresFailure(() => f.runtime.unsafe(`SET ROLE ${role}`))).toBe(
				'42501',
			);

			const otherAdmin = f.connection(
				(await postgresIdentity(f.admin)).current_user,
				f.databases[1],
			);

			await otherAdmin.unsafe(
				"CREATE TABLE private_items(value TEXT); INSERT INTO private_items VALUES('private')",
			);
			expect(
				await capturePostgresFailure(() =>
					f.connection(role, f.databases[1]).unsafe('SELECT * FROM private_items'),
				),
			).toBe('42501');
		});
	},
	30000,
);

postgresTest(
	'local provisioning refuses unsafe existing roles and memberships',
	async () => {
		await withPostgresProvisioningFixture(async (f) => {
			const role = f.runtimeRole.replace('_app_', '_wrong_ops_');

			f.ownRole(role);
			await f.admin.unsafe(
				`CREATE ROLE ${role} LOGIN PASSWORD '${f.password}'
      NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS`,
			);
			const runtimeUrl = new URL(process.env.MIGRATION_DATABASE_URL ?? '');

			runtimeUrl.pathname = `/${f.databases[0]}`;
			runtimeUrl.username = f.runtimeRole;
			runtimeUrl.password = f.password;
			const operationsUrl = new URL(runtimeUrl);

			operationsUrl.username = role;
			const options = resolveLocalOperationsRole({
				runtimeUrl: runtimeUrl.href,
				operationsUrl: operationsUrl.href,
				migrationUrl: process.env.MIGRATION_DATABASE_URL,
			});

			await expect(
				ensureLocalPostgresOperationsRole(f.admin, options, { APP_ENV: 'local' }),
			).rejects.toThrow('Existing local operations role has unsafe attributes');
			expect((await postgresIdentity(f.connection(role))).rolbypassrls).toBe(false);
			await expect(
				ensureLocalPostgresOperationsRole(f.admin, options, { APP_ENV: 'production' }),
			).rejects.toThrow('must be provisioned externally');
			expect((await postgresIdentity(f.connection(role))).rolbypassrls).toBe(false);

			const memberRole = role.replace('_wrong_ops_', '_member_ops_');

			f.ownRole(memberRole);
			await f.admin.unsafe(
				`CREATE ROLE ${memberRole} LOGIN PASSWORD '${f.password}'
      NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT BYPASSRLS;
      GRANT ${memberRole} TO ${f.runtimeRole}`,
			);
			operationsUrl.username = memberRole;
			await expect(
				ensureLocalPostgresOperationsRole(
					f.admin,
					resolveLocalOperationsRole({
						runtimeUrl: runtimeUrl.href,
						operationsUrl: operationsUrl.href,
						migrationUrl: process.env.MIGRATION_DATABASE_URL,
					}),
					{ APP_ENV: 'local' },
				),
			).rejects.toThrow('Existing local operations role has unsafe attributes');
			expect((await postgresIdentity(f.runtime)).rolbypassrls).toBe(false);
		});
	},
	30000,
);
