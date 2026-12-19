import { expect } from 'bun:test';

import { SQL } from 'bun';

import { ensureDatabase, withMigrationDatabase } from '../../src/bootstrap/databaseCommands';
import { postgresUrlOptions } from '../../src/core/database/postgresNative';
import {
	ensurePostgresDatabaseAndAppRole,
	grantPostgresAppRolePrivileges,
	inspectCurrentPostgresRole,
	quoteSqlIdentifier,
} from '../../src/core/tenant/postgresAppRole';
import { postgresAdminTest } from '../helpers/infrastructure';

type Cluster = {
	readonly admin: (database?: string) => SQL;
	readonly url: (user: string, password: string, database: string) => string;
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
					production: false,
					provision: true,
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

		await withMigrationDatabase(
			{ url: cluster.url('runtime', '', name) },
			async (database) => database.unsafe('INSERT INTO migration_witness VALUES (1)'),
			{ environment: { MIGRATION_DATABASE_URL: admin.href }, grantRuntimePrivileges: false },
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
						production: false,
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
				await grantPostgresAppRolePrivileges(admin, { database, role, rls: false });
				const runtime = new SQL({ ...postgresUrlOptions(runtimeUrl), max: 1 });

				try {
					expect(
						await runtime.unsafe('SELECT current_database() AS name, current_user AS role'),
					).toEqual([{ name: database, role }]);
					expect(await runtime.unsafe('SELECT count(*)::int AS n FROM plain_items')).toEqual([
						{ n: 0 },
					]);
					// TEMPORARY is revoked from PUBLIC and the runtime role during provisioning.
					expect((await inspectCurrentPostgresRole(runtime))?.can_create_temp).toBe(false);
					await expect(runtime.unsafe('CREATE TEMP TABLE plain_items (id INT)')).rejects.toThrow(
						'permission denied to create temporary tables',
					);
				} finally {
					await runtime.close({ timeout: 1 });
				}
			}
		}),
	60_000,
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
				production: false,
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
				{ environment: { APP_ENV: 'local', MIGRATION_DATABASE_URL: wrong.href } },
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
	'RLS grants refuse tenant rows the runtime role can reach without forced row security',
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
				production: false,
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
					runtimeGrants: { stripe_webhook_event: { privileges: ['INSERT'], shared: true } },
					unisolatedTables: { exempt },
				});

			const runtimeRole = quoteSqlIdentifier(role);

			await admin.unsafe(`CREATE TABLE notes (id INT, tenant_id INT);
CREATE TABLE lookups (id INT, label TEXT);
GRANT SELECT ON lookups TO ${runtimeRole};
ALTER TABLE notes ENABLE ROW LEVEL SECURITY;
ALTER TABLE notes FORCE ROW LEVEL SECURITY;
CREATE POLICY isolation ON notes USING (tenant_id = 1)`);
			// Forced RLS tables and tables without tenant_id pass.
			await grant();

			const refused = async (setup: string, expected: string) => {
				await admin.unsafe(setup);
				await expect(grant()).rejects.toThrow(
					`Runtime role ${role} can read or write tenant rows that row-level security does not isolate: ${expected}`,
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

			await refused(
				`CREATE TABLE tasks (id INT, tenant_id INT);
ALTER TABLE tasks ENABLE ROW LEVEL SECURITY;
ALTER TABLE tasks FORCE ROW LEVEL SECURITY;
CREATE TABLE orders (id INT, tenant_id INT);
GRANT SELECT ON orders TO ${runtimeRole}`,
				'orders (table without forced row-level security)',
			);
			// The refusal rolled the whole grant batch back, and a deliberately shared table
			// passes once it is listed.
			expect(await canRead('tasks')).toBe(false);
			await grant(['orders']);
			expect(await canRead('tasks')).toBe(true);
			await admin.unsafe(`REVOKE ALL ON orders FROM ${runtimeRole}`);
			await grant();
			await refused(
				`GRANT UPDATE (tenant_id) ON orders TO ${runtimeRole}`,
				'orders (table without forced row-level security)',
			);
			await admin.unsafe(`REVOKE ALL ON orders FROM ${runtimeRole}`);
			await refused(
				`CREATE VIEW note_titles AS SELECT id, tenant_id FROM notes; GRANT SELECT ON note_titles TO ${runtimeRole}`,
				'note_titles (view without security_invoker)',
			);
			await admin.unsafe('ALTER VIEW note_titles SET (security_invoker = true)');
			await grant();
			await refused(
				`CREATE MATERIALIZED VIEW note_counts AS SELECT tenant_id, count(*) FROM notes GROUP BY tenant_id; GRANT SELECT ON note_counts TO ${runtimeRole}`,
				'note_counts (materialized view)',
			);
			await admin.unsafe(`REVOKE ALL ON note_counts FROM ${runtimeRole}`);
			// PUBLIC grants reach the runtime role too.
			await refused(
				'GRANT SELECT ON orders TO PUBLIC',
				'orders (table without forced row-level security)',
			);
			await grant(['orders', 'unused']);
			// A table declared shared passes unlisted, and the runtime role may record an event
			// but not read the table.
			await admin.unsafe(
				'CREATE TABLE stripe_webhook_event (id TEXT PRIMARY KEY, event_type TEXT NOT NULL, tenant_id INT)',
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
	60_000,
);
