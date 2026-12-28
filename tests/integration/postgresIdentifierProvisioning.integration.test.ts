import { expect } from 'bun:test';

import { SQL } from 'bun';

import { ensureDatabase, withMigrationDatabase } from '../../src/bootstrap/databaseCommands';
import { postgresUrlOptions } from '../../src/core/database/postgresNative';
import {
	ensurePostgresDatabaseAndAppRole,
	grantPostgresAppRolePrivileges,
	quoteSqlIdentifier,
} from '../../src/core/workspace/postgresAppRole';
import { withAdminConnection } from '../helpers/adminConnection';
import { postgresAdminTest } from '../helpers/infrastructure';
import { inspectCurrentPostgresRole } from '../helpers/postgresAppRole';

type Cluster = {
	readonly admin: (database?: string) => SQL;
	readonly url: (user: string, password: string, database: string) => string;
	readonly createMigrationAuthority: () => Promise<string>;
	readonly ownDatabase: (name: string) => void;
	readonly ownRole: (name: string) => void;
	readonly suffix: string;
};

/** Cluster objects with names PostgreSQL must quote; every database and role made here is dropped. */
async function withCluster(work: (cluster: Cluster) => Promise<void>): Promise<void> {
	const base = new URL(process.env.MIGRATION_DATABASE_URL ?? '');

	const suffix = crypto.randomUUID().replaceAll('-', '').slice(0, 10);

	const clients: SQL[] = [];

	const databases: string[] = [];

	const roles: string[] = [];

	const url = (user: string, password: string, database: string) => {
		const target = new URL(base);

		target.username = encodeURIComponent(user);
		target.password = encodeURIComponent(password);
		target.pathname = `/${encodeURIComponent(database)}`;

		return target.href;
	};

	const admin = (database = 'postgres') => {
		const target = new URL(base);

		target.pathname = `/${encodeURIComponent(database)}`;
		const sql = new SQL({ ...postgresUrlOptions(target.href), max: 1 });

		clients.push(sql);

		return sql;
	};

	const control = admin();

	let failure: unknown;

	try {
		await work({
			admin,
			url,
			async createMigrationAuthority() {
				const role = `migration_admin_${suffix}`;

				const password = crypto.randomUUID();

				await control.unsafe(`CREATE ROLE ${role} SUPERUSER LOGIN PASSWORD '${password}'`);
				roles.push(role);

				return url(role, password, 'postgres');
			},
			ownDatabase: (name) => databases.push(name),
			ownRole: (name) => roles.push(name),
			suffix,
		});
	} catch (error) {
		failure = error;
	}

	for (const client of clients.filter((client) => client !== control)) {
		await client.close({ timeout: 1 });
	}

	for (const database of databases) {
		await control.unsafe(`DROP DATABASE IF EXISTS ${quoteSqlIdentifier(database)} WITH (FORCE)`);
	}

	for (const role of roles) {
		await control.unsafe(`DROP ROLE IF EXISTS ${quoteSqlIdentifier(role)}`);
	}

	await control.close({ timeout: 1 });

	if (failure !== undefined) {
		throw failure;
	}
}

/** What `migrate` does once provisioning is done, with no migration left to run. */
function migrateNothing(
	runtimeUrl: string,
	environment: { readonly MIGRATION_DATABASE_URL: string; readonly [name: string]: string },
	workspaces = false,
): Promise<void> {
	return withMigrationDatabase({ url: runtimeUrl }, async () => {}, {
		environment: { APP_ENV: 'local', ...environment },
		workspaces,
	});
}

postgresAdminTest(
	'provisioning refuses a custom runtime role that can assume an elevated login',
	() =>
		withCluster(async (cluster) => {
			const runtime = `migration_runtime_${cluster.suffix}`;

			const privileged = `migration_privileged_${cluster.suffix}`;

			const database = `migration_role_${cluster.suffix}`;

			const control = cluster.admin();

			cluster.ownDatabase(database);
			// A membership is removed when its runtime role is dropped.
			cluster.ownRole(runtime);
			cluster.ownRole(privileged);
			await control.unsafe(`CREATE ROLE ${privileged} BYPASSRLS`);
			await control.unsafe(`CREATE ROLE ${runtime} LOGIN NOSUPERUSER NOBYPASSRLS`);
			await control.unsafe(`GRANT ${privileged} TO ${runtime}`);

			await expect(
				ensureDatabase({
					runtimeUrl: cluster.url(runtime, 'test-password', database),
					migrationUrl: process.env.MIGRATION_DATABASE_URL,
					workspaces: false,
				}),
			).rejects.toThrow('configured runtime role must be a restricted PostgreSQL login');

			expect(
				await control.unsafe("SELECT pg_has_role($1::name, $2::name, 'MEMBER') AS member", [
					runtime,
					privileged,
				]),
			).toEqual([{ member: true }]);
		}),
);

postgresAdminTest('migration targeting preserves a literal percent escape in a database name', () =>
	withCluster(async (cluster) => {
		const name = `migration%5F${cluster.suffix}`;

		const alias = `migration_${cluster.suffix}`;

		for (const database of [name, alias]) {
			cluster.ownDatabase(database);
			await cluster.admin().unsafe(`CREATE DATABASE ${quoteSqlIdentifier(database)}`);
			await cluster.admin(database).unsafe('CREATE TABLE migration_witness (id integer)');
		}

		const admin = new URL(process.env.MIGRATION_DATABASE_URL ?? '');

		await withAdminConnection(
			{ url: cluster.url('runtime', '', name) },
			admin.href,
			async (database) => database.unsafe('INSERT INTO migration_witness VALUES (1)'),
		);

		expect(await cluster.admin(name).unsafe('SELECT id FROM migration_witness')).toEqual([
			{ id: 1 },
		]);
		expect(await cluster.admin(alias).unsafe('SELECT id FROM migration_witness')).toEqual([]);
	}),
);

postgresAdminTest(
	'reserved, uppercase, digit-leading and quoted database and role names provision and connect',
	() =>
		withCluster(async (cluster) => {
			const password = `Pw-${cluster.suffix}`;

			const migrationUrl = process.env.MIGRATION_DATABASE_URL ?? '';

			const cases = [
				// The database names generated apps had: reserved words, uppercase, a leading digit.
				{ database: `user`, role: `Order_${cluster.suffix}` },
				{ database: `MyApp_${cluster.suffix}`, role: `user_${cluster.suffix}` },
				{ database: `9app_${cluster.suffix}`, role: `9Role-${cluster.suffix}` },
				{ database: `a "b' ${cluster.suffix}`, role: `r"o'le ${cluster.suffix}` },
			];

			const control = cluster.admin();

			for (const { database, role } of cases) {
				const preexisting = await control.unsafe('SELECT 1 FROM pg_database WHERE datname = $1', [
					database,
				]);

				// `user` is the one fixed name; leave a database this run did not create alone.
				if (preexisting.length > 0) {
					continue;
				}

				cluster.ownDatabase(database);
				cluster.ownRole(role);
				const runtimeUrl = cluster.url(role, password, database);

				for (const rls of [false, true]) {
					await ensurePostgresDatabaseAndAppRole({
						runtimeUrl,
						migrationUrl,
						role,
						password,
						rls,
						warn: () => {
							throw new Error('An explicit MIGRATION_DATABASE_URL must not warn.');
						},
					});
				}

				const admin = cluster.admin(database);

				await admin.unsafe('CREATE TABLE plain_items (id INT)');

				for (const rls of [true, false]) {
					await grantPostgresAppRolePrivileges(admin, { database, role, rls });
				}

				const runtime = new SQL({ ...postgresUrlOptions(runtimeUrl), max: 1 });

				try {
					expect(
						await runtime.unsafe('SELECT current_database() AS name, current_user AS role'),
					).toEqual([{ name: database, role }]);
					expect(await runtime.unsafe('SELECT count(*)::int AS n FROM plain_items')).toEqual([
						{ n: 0 },
					]);
					// The grants revoke TEMPORARY from PUBLIC and the runtime role.
					expect((await inspectCurrentPostgresRole(runtime))?.can_create_temp).toBe(false);
					await expect(runtime.unsafe('CREATE TEMP TABLE plain_items (id INT)')).rejects.toThrow(
						'permission denied to create temporary tables',
					);
				} finally {
					await runtime.close({ timeout: 1 });
				}
			}
		}),
);

postgresAdminTest(
	'a database name PostgreSQL would truncate is refused before connecting',
	async () => {
		const tried: string[] = [];

		const name = 'c'.repeat(64);

		await expect(
			ensurePostgresDatabaseAndAppRole({
				runtimeUrl: `postgresql://strata_app:x@localhost/${name}`,
				migrationUrl: process.env.MIGRATION_DATABASE_URL,
				connect: (url) => {
					tried.push(url);

					throw new Error('must not connect');
				},
			}),
		).rejects.toThrow(
			`Postgres database name "${name}" is 64 bytes long; PostgreSQL limits identifiers to 63 bytes and would truncate it.`,
		);
		expect(tried).toEqual([]);
	},
);

postgresAdminTest(
	'a failing MIGRATION_DATABASE_URL is reported and the development superuser is never tried',
	async () => {
		const admin = new URL(process.env.MIGRATION_DATABASE_URL ?? '');

		const wrong = new URL(admin);

		wrong.username = 'weird_admin';
		wrong.password = 'WrongPw';
		const runtime = new URL(admin);

		runtime.username = 'strata_app';
		runtime.password = 'dev-strata-app-change-me';
		const warnings: string[] = [];

		const warn = console.warn;

		console.warn = (message: string) => warnings.push(message);
		let failure: unknown;

		try {
			await withMigrationDatabase(
				{ url: runtime.href },
				async () => {
					throw new Error('The migration must not run.');
				},
				{
					environment: { APP_ENV: 'local', MIGRATION_DATABASE_URL: wrong.href },
					workspaces: false,
				},
			);
		} catch (error) {
			failure = error;
		} finally {
			console.warn = warn;
		}

		expect(failure).toBeInstanceOf(AggregateError);
		const message = (failure as Error).message;

		expect(message).toStartWith(
			`Could not open an administrative PostgreSQL connection. Tried:\n- weird_admin@${admin.host}${admin.pathname} (MIGRATION_DATABASE_URL): `,
		);
		expect(message).toContain('weird_admin');
		expect(message.split('\n')).toHaveLength(2);
		expect(message).not.toContain('WrongPw');
		expect(warnings).toEqual([]);
	},
);

postgresAdminTest(
	'RLS grants refuse workspace rows the runtime role can reach without forced row security',
	() =>
		withCluster(async (cluster) => {
			const database = `strata_unisolated_${cluster.suffix}`;

			const role = `strata_unisolated_app_${cluster.suffix}`;

			const password = `Pw-${cluster.suffix}`;

			cluster.ownDatabase(database);
			cluster.ownRole(role);
			await ensurePostgresDatabaseAndAppRole({
				runtimeUrl: cluster.url(role, password, database),
				migrationUrl: process.env.MIGRATION_DATABASE_URL,
				role,
				password,
				rls: true,
			});
			const admin = cluster.admin(database);

			// Stripe event ids are global: the application declares its event table shared.
			const grant = (exempt: readonly string[] = []) =>
				grantPostgresAppRolePrivileges(admin, {
					database,
					role,
					rls: true,
					runtimeGrants: {
						stripe_webhook_event: { privileges: ['INSERT'], shared: true },
						lookups: { privileges: ['SELECT'], shared: true },
					},
					unisolatedTables: { exempt },
				});

			const runtimeRole = quoteSqlIdentifier(role);

			await admin.unsafe(`CREATE TABLE notes (id INT, workspace_id INT);
CREATE TABLE lookups (id INT, label TEXT);
GRANT SELECT ON lookups TO ${runtimeRole};
ALTER TABLE notes ENABLE ROW LEVEL SECURITY;
ALTER TABLE notes FORCE ROW LEVEL SECURITY;
CREATE POLICY isolation ON notes USING (workspace_id = 1)`);
			// Forced RLS tables and explicitly shared tables pass.
			await grant();

			const refused = async (setup: string, expected: string) => {
				await admin.unsafe(setup);
				await expect(grant()).rejects.toThrow(
					`Runtime role ${role} can reach a schema that fails workspace isolation validation: ${expected}`,
				);
			};

			const canRead = async (table: string) =>
				(
					await admin.unsafe('SELECT has_table_privilege($1, $2, $3) AS granted', [
						role,
						table,
						'SELECT',
					])
				)[0]?.granted;

			await admin.unsafe('CREATE TABLE custom_scope (id INT, workspace_id INT)');
			await expect(
				grantPostgresAppRolePrivileges(admin, {
					database,
					role,
					rls: true,
					runtimeGrants: {
						lookups: { privileges: ['SELECT'], shared: true },
						custom_scope: { privileges: ['SELECT'] },
					},
				}),
			).rejects.toThrow(
				'custom_scope (table without forced row-level security or explicit shared ownership)',
			);
			expect(await canRead('custom_scope')).toBe(false);
			expect(await canRead('lookups')).toBe(true);

			await refused(
				`CREATE TABLE tasks (id INT, workspace_id INT);
ALTER TABLE tasks ENABLE ROW LEVEL SECURITY;
ALTER TABLE tasks FORCE ROW LEVEL SECURITY;
CREATE TABLE orders (id INT, workspace_id INT);
GRANT SELECT ON orders TO ${runtimeRole}`,
				'orders (table without forced row-level security or explicit shared ownership)',
			);
			// The refusal rolled the whole grant batch back, and a deliberately shared table
			// passes once it is listed.
			expect(await canRead('tasks')).toBe(false);
			await grant(['orders']);
			expect(await canRead('tasks')).toBe(true);
			await admin.unsafe(`REVOKE ALL ON orders FROM ${runtimeRole}`);
			await grant();
			await refused(
				`GRANT UPDATE (workspace_id) ON orders TO ${runtimeRole}`,
				'orders (table without forced row-level security or explicit shared ownership)',
			);
			await admin.unsafe(`REVOKE ALL ON orders FROM ${runtimeRole}`);
			await refused(
				`CREATE VIEW note_titles AS SELECT id, workspace_id FROM notes; GRANT SELECT ON note_titles TO ${runtimeRole}`,
				'note_titles (view without security_invoker)',
			);
			await admin.unsafe('ALTER VIEW note_titles SET (security_invoker = true)');
			await grant();
			await refused(
				`CREATE MATERIALIZED VIEW note_counts AS SELECT workspace_id, count(*) FROM notes GROUP BY workspace_id; GRANT SELECT ON note_counts TO ${runtimeRole}`,
				'note_counts (materialized view requires explicit shared ownership)',
			);
			await admin.unsafe(`REVOKE ALL ON note_counts FROM ${runtimeRole}`);
			// PUBLIC grants reach the runtime role too.
			await refused(
				'GRANT SELECT ON orders TO PUBLIC',
				'orders (table without forced row-level security or explicit shared ownership)',
			);
			await grant(['orders', 'unused']);
			// A table declared shared passes unlisted, and the runtime role may record an event
			// but not read the table.
			await admin.unsafe(
				'CREATE TABLE stripe_webhook_event (id TEXT PRIMARY KEY, event_type TEXT NOT NULL, workspace_id INT)',
			);
			await grant(['orders']);
			const privilege = async (kind: string) =>
				(
					await admin.unsafe('SELECT has_table_privilege($1, $2, $3) AS granted', [
						role,
						'stripe_webhook_event',
						kind,
					])
				)[0]?.granted;

			expect(await privilege('INSERT')).toBe(true);
			expect(await privilege('SELECT')).toBe(false);
		}),
);

postgresAdminTest(
	'custom runtime authority is rejected before creating a database or changing credentials',
	() =>
		withCluster(async (cluster) => {
			const control = cluster.admin();

			const migrationUrl = await cluster.createMigrationAuthority();

			const database = `restricted_missing_${cluster.suffix}`;

			const runtime = `restricted_login_${cluster.suffix}`;

			const parent = `restricted_group_${cluster.suffix}`;

			const ordinary = `restricted_ordinary_${cluster.suffix}`;

			const operations = `restricted_operations_${cluster.suffix}`;

			cluster.ownDatabase(database);
			const operationsUrl = cluster.url(operations, 'operations-password', database);

			for (const role of [runtime, parent, ordinary, operations]) {
				cluster.ownRole(role);
			}

			await control.unsafe(`CREATE ROLE ${runtime} LOGIN PASSWORD 'original-password'`);
			await control.unsafe(`CREATE ROLE ${parent}`);
			await control.unsafe(`CREATE ROLE ${ordinary}`);
			await control.unsafe(`GRANT ${parent} TO ${runtime} WITH INHERIT FALSE, SET TRUE`);
			const snapshot = () =>
				control.unsafe(
					'SELECT rolname, rolpassword, rolsuper, rolcreatedb, rolcreaterole, rolreplication, rolbypassrls FROM pg_authid WHERE rolname = ANY($1::text[]) ORDER BY rolname',
					[[runtime, parent, ordinary]],
				);

			const rejectUnchanged = async (workspaces: boolean) => {
				const before = await snapshot();

				await expect(
					ensureDatabase({
						runtimeUrl: cluster.url(runtime, 'original-password', database),
						migrationUrl,
						operationsUrl,
						workspaces,
					}),
				).rejects.toThrow('configured runtime role must be a restricted PostgreSQL login');
				expect(await snapshot()).toEqual(before);
				expect(
					await control.unsafe('SELECT 1 FROM pg_database WHERE datname = $1', [database]),
				).toEqual([]);
			};

			for (const attribute of ['SUPERUSER', 'CREATEDB', 'CREATEROLE', 'REPLICATION', 'BYPASSRLS']) {
				await control.unsafe(`ALTER ROLE ${runtime} ${attribute}`);
				await rejectUnchanged(true);
				await control.unsafe(`ALTER ROLE ${runtime} NO${attribute}`);
			}

			for (const predefined of [
				'pg_read_all_data',
				'pg_write_all_data',
				'pg_monitor',
				'pg_read_all_settings',
				'pg_read_all_stats',
				'pg_stat_scan_tables',
				'pg_execute_server_program',
				'pg_read_server_files',
				'pg_write_server_files',
				'pg_signal_backend',
				'pg_signal_autovacuum_worker',
				'pg_checkpoint',
				'pg_create_subscription',
				'pg_use_reserved_connections',
				'pg_maintain',
			]) {
				await control.unsafe(`GRANT ${predefined} TO ${parent}`);
				await rejectUnchanged(true);
				await rejectUnchanged(false);
				await control.unsafe(`REVOKE ${predefined} FROM ${parent}`);
			}

			await control.unsafe(`GRANT ${ordinary} TO ${parent} WITH ADMIN OPTION`);
			await rejectUnchanged(false);
			await control.unsafe(`REVOKE ${ordinary} FROM ${parent}`);

			const otherDatabase = `restricted_other_${cluster.suffix}`;

			cluster.ownDatabase(otherDatabase);
			await control.unsafe(`CREATE DATABASE ${otherDatabase} OWNER ${parent}`);
			await rejectUnchanged(true);
		}),
);

postgresAdminTest(
	'custom role ownership and inherited protected grants reject atomically in existing databases',
	() =>
		withCluster(async (cluster) => {
			const control = cluster.admin();

			const migrationUrl = await cluster.createMigrationAuthority();

			const database = `restricted_objects_${cluster.suffix}`;

			const runtime = `restricted_objects_login_${cluster.suffix}`;

			const parent = `restricted_objects_group_${cluster.suffix}`;

			const operations = `restricted_objects_operations_${cluster.suffix}`;

			cluster.ownDatabase(database);
			cluster.ownRole(runtime);
			cluster.ownRole(parent);
			cluster.ownRole(operations);
			await control.unsafe(`CREATE DATABASE ${database}`);
			await control.unsafe(`CREATE ROLE ${runtime} LOGIN PASSWORD 'original-password'`);
			await control.unsafe(`CREATE ROLE ${parent}`);
			await control.unsafe(`GRANT ${parent} TO ${runtime}`);
			const admin = cluster.admin(database);

			await admin.unsafe(
				'CREATE TABLE workspaces (id serial); INSERT INTO workspaces VALUES (901); CREATE TABLE allowed (id integer)',
			);
			const snapshot = () =>
				admin.unsafe(
					"SELECT relname, relacl, (SELECT datacl FROM pg_database WHERE datname = current_database()) AS database_acl, (SELECT nspacl FROM pg_namespace WHERE nspname = 'public') AS schema_acl FROM pg_class WHERE relnamespace = 'public'::regnamespace ORDER BY relname",
				);

			const runtimeUrl = cluster.url(runtime, 'original-password', database);

			const operationsUrl = cluster.url(operations, 'operations-password', database);

			const refused = async (step: () => Promise<void>, message: string) => {
				const before = await snapshot();

				await expect(step()).rejects.toThrow(message);
				expect(await snapshot()).toEqual(before);
				expect(await admin.unsafe('SELECT id FROM workspaces')).toEqual([{ id: 901 }]);
				expect(
					await control.unsafe('SELECT 1 FROM pg_roles WHERE rolname = $1', [operations]),
				).toEqual([]);
			};

			/** Refused by the grants that end every migration. */
			const reject = (message: string) =>
				refused(
					() =>
						migrateNothing(
							runtimeUrl,
							{ MIGRATION_DATABASE_URL: migrationUrl, OPERATIONS_DATABASE_URL: operationsUrl },
							true,
						),
					message,
				);

			/** Ownership and `CREATE` are refused before the migrations as well. */
			const rejectTwice = async (message: string) => {
				await refused(
					() => ensureDatabase({ runtimeUrl, migrationUrl, operationsUrl, workspaces: true }),
					'restricted PostgreSQL login',
				);
				await reject(message);
			};

			await admin.unsafe(`CREATE SCHEMA owned AUTHORIZATION ${parent}`);
			await rejectTwice('incompatible inherited or PUBLIC privileges');
			await admin.unsafe('DROP SCHEMA owned');
			await admin.unsafe(`ALTER TABLE allowed OWNER TO ${parent}`);
			await rejectTwice('fails workspace isolation validation: allowed');
			await admin.unsafe('ALTER TABLE allowed OWNER TO postgres');
			await admin.unsafe(`GRANT CREATE ON SCHEMA public TO ${parent}`);
			await rejectTwice('incompatible inherited or PUBLIC privileges');
			await admin.unsafe(`REVOKE CREATE ON SCHEMA public FROM ${parent}`);
			await admin.unsafe(`GRANT SELECT ON workspaces TO ${parent}`);
			await reject('fails workspace isolation validation: workspace');
			await admin.unsafe(
				'ALTER TABLE workspaces ENABLE ROW LEVEL SECURITY; ALTER TABLE workspaces FORCE ROW LEVEL SECURITY',
			);
			await reject('incompatible inherited or PUBLIC privileges');
			await admin.unsafe(`REVOKE SELECT ON workspaces FROM ${parent}`);
			await admin.unsafe(`GRANT UPDATE (id) ON workspaces TO ${parent}`);
			await reject('incompatible inherited or PUBLIC privileges');
			await admin.unsafe(`REVOKE UPDATE (id) ON workspaces FROM ${parent}`);
			await admin.unsafe(`GRANT USAGE ON SEQUENCE workspaces_id_seq TO ${parent}`);
			await reject('incompatible inherited or PUBLIC privileges');
			await admin.unsafe(`REVOKE USAGE ON SEQUENCE workspaces_id_seq FROM ${parent}`);
			await admin.unsafe(`GRANT TRUNCATE ON allowed TO ${parent}`);
			await reject('incompatible inherited or PUBLIC privileges');
			await admin.unsafe(`REVOKE TRUNCATE ON allowed FROM ${parent}`);
		}),
);

postgresAdminTest(
	'restricted custom credentials and ordinary application groups retain working runtime permissions',
	() =>
		withCluster(async (cluster) => {
			const control = cluster.admin();

			const migrationUrl = await cluster.createMigrationAuthority();

			const parent = `restricted_safe_group_${cluster.suffix}`;

			cluster.ownRole(parent);
			await control.unsafe(`CREATE ROLE ${parent}`);
			for (const rls of [true, false]) {
				const database = `restricted_safe_${rls}_${cluster.suffix}`;

				const runtime = `restricted_safe_login_${rls}_${cluster.suffix}`;

				cluster.ownDatabase(database);
				cluster.ownRole(runtime);
				const runtimeUrl = cluster.url(runtime, 'original-password', database);

				const operations = `restricted_safe_operations_${cluster.suffix}`;

				cluster.ownRole(operations);
				const operationsUrl = cluster.url(operations, 'operations-password', database);

				const migrate = async () => {
					await ensureDatabase({ runtimeUrl, migrationUrl, operationsUrl, workspaces: rls });
					await migrateNothing(
						runtimeUrl,
						{ MIGRATION_DATABASE_URL: migrationUrl, OPERATIONS_DATABASE_URL: operationsUrl },
						rls,
					);
				};

				await migrate();
				const admin = cluster.admin(database);

				await admin.unsafe(
					'CREATE TABLE users (id serial PRIMARY KEY, value text); CREATE TABLE workspaces (id integer)',
				);

				if (rls) {
					await admin.unsafe(
						'ALTER TABLE users ENABLE ROW LEVEL SECURITY; ALTER TABLE users FORCE ROW LEVEL SECURITY; CREATE POLICY app_access ON users USING (true) WITH CHECK (true)',
					);
				}

				await admin.unsafe(
					`GRANT SELECT, INSERT, UPDATE, DELETE ON users TO ${parent}; GRANT USAGE ON SCHEMA public TO ${parent}`,
				);
				await control.unsafe(`GRANT ${parent} TO ${runtime}`);
				const passwordBefore = await control.unsafe(
					'SELECT rolpassword FROM pg_authid WHERE rolname = $1',
					[runtime],
				);

				await migrate();
				expect(
					await control.unsafe('SELECT rolpassword FROM pg_authid WHERE rolname = $1', [runtime]),
				).toEqual(passwordBefore);
				const login = new SQL({ ...postgresUrlOptions(runtimeUrl), max: 1 });

				try {
					await login.unsafe(
						"INSERT INTO users (value) VALUES ('before'); UPDATE users SET value = 'after'",
					);
					expect(await login.unsafe('SELECT id, value FROM users')).toEqual([
						{ id: 1, value: 'after' },
					]);
					await expect(login.unsafe('CREATE TABLE forbidden (id integer)')).rejects.toMatchObject({
						errno: '42501',
					});
					await expect(login.unsafe('TRUNCATE users')).rejects.toMatchObject({ errno: '42501' });

					if (rls) {
						await expect(login.unsafe('SELECT * FROM workspaces')).rejects.toMatchObject({
							errno: '42501',
						});
					}

					await login.unsafe('DELETE FROM users');
				} finally {
					await login.close();
				}
			}
		}),
);
