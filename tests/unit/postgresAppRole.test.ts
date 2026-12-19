import { describe, expect, test } from 'bun:test';

import { POSTGRES_SERVER_VERSION_SQL } from '../../src/core/database/postgresVersion.ts';
import { ensurePostgresDatabaseAndAppRole as ensureFromEnableTenantRls } from '../../src/core/tenant/enableTenantRls.ts';
import {
	assertPostgresIdentifier,
	assertPostgresRoleCannotBypassRls,
	dropPostgresTablesAsAdmin,
	ensurePostgresAppRole,
	ensurePostgresDatabaseAndAppRole,
	grantPostgresAppRolePrivileges,
	inspectCurrentPostgresRole,
	isPostgresUrl,
	openPostgresAdminConnection,
	POSTGRES_APP_ROLE,
	POSTGRES_APP_ROLE_PASSWORD,
	POSTGRES_IDENTIFIER_MAX_BYTES,
	POSTGRES_SUPERUSER_PASSWORD,
	postgresAdminUrls,
	postgresAppRoleCreateSql,
	postgresAppRoleSql,
	postgresDatabaseNameFromUrl,
	postgresRoleWarnings,
	type PostgresSql,
	postgresTenantSchemaProblemsSql,
	postgresUrlUsername,
	quoteSqlIdentifier,
	quoteSqlLiteral,
	resolvePostgresAdminUrl,
} from '../../src/core/tenant/postgresAppRole.ts';
import { restoreEnvVar } from '../helpers/restoreEnv';

const supportedVersion = { server_version_num: '190000' };

const LOCAL = { production: false } as const;

function createFakeCluster(existing: string[] = []) {
	const databases = new Set(existing);

	const calls: string[] = [];

	const tried: string[] = [];

	return {
		calls,
		tried,
		connect(url: string): PostgresSql {
			tried.push(url);

			return {
				async unsafe<T>(query: string, params?: readonly unknown[]) {
					if (query === POSTGRES_SERVER_VERSION_SQL) {
						return [supportedVersion] as T[];
					}

					calls.push(`${query} ${JSON.stringify(params ?? [])} @${new URL(url).pathname}`);

					if (query === 'SELECT current_database() AS name') {
						return [{ name: new URL(url).pathname.slice(1) }] as T[];
					}

					if (query.includes('FROM pg_database')) {
						const name = String(params?.[0] ?? '');

						if (databases.has(name)) {
							return [{ ok: 1 }] as T[];
						}

						return [] as T[];
					}

					if (query.startsWith('CREATE DATABASE ')) {
						databases.add(query.slice('CREATE DATABASE '.length).trim());
					}

					if (query.includes('FROM pg_roles')) {
						return [
							{
								rolname: 'strata_app',
								rolsuper: false,
								rolbypassrls: false,
								owns_rls_tables: false,
								has_privileged_membership: false,
							},
						] as T[];
					}

					return [] as T[];
				},
				async close() {
					calls.push(`close ${new URL(url).pathname}`);
				},
			};
		},
	};
}

function fakeSql(
	calls: string[],
	options: { failPing?: boolean; databases?: string[] } = {},
): PostgresSql {
	return {
		async unsafe<T>(query: string, params?: readonly unknown[]) {
			if (query === POSTGRES_SERVER_VERSION_SQL) {
				return [supportedVersion] as T[];
			}

			calls.push(`${query} ${JSON.stringify(params ?? [])}`);

			if (!options.failPing && query === 'SELECT current_database() AS name') {
				return [{ name: 'strata_db' }] as T[];
			}

			if (options.failPing && query === 'SELECT current_database() AS name') {
				throw new Error('ping failed');
			}

			if (query.includes('FROM pg_database')) {
				const name = String(params?.[0] ?? '');

				if ((options.databases ?? ['strata_db']).includes(name)) {
					return [{ ok: 1 }] as T[];
				}

				return [] as T[];
			}

			if (query.includes('FROM pg_roles')) {
				return [
					{
						rolname: 'strata_app',
						rolsuper: false,
						rolbypassrls: false,
						owns_rls_tables: false,
						has_privileged_membership: false,
					},
				] as T[];
			}

			return [] as T[];
		},
		async close() {
			calls.push('close');
		},
	};
}

describe('postgresAppRole', () => {
	test('shared relation names cannot contain the tenant schema block delimiter', () => {
		expect(() =>
			postgresTenantSchemaProblemsSql({
				unisolatedTables: { exempt: ['fixture$strata_tenant_schema$relation'] },
			}),
		).toThrow('Invalid shared relation name.');
	});

	test('startup role checks refuse RLS ownership and inherited privileged access independently', () => {
		const role = {
			rolname: 'application_runtime',
			rolsuper: false,
			rolbypassrls: false,
			owns_rls_tables: false,
			has_privileged_membership: false,
		};

		expect(() => assertPostgresRoleCannotBypassRls(role, 'APP_DATABASE_URL')).not.toThrow();
		expect(() =>
			assertPostgresRoleCannotBypassRls({ ...role, owns_rls_tables: true }, 'APP_DATABASE_URL'),
		).toThrow(
			'APP_DATABASE_URL role application_runtime owns RLS tables directly or through membership. Use a separate migration owner.',
		);
		expect(() =>
			assertPostgresRoleCannotBypassRls(
				{ ...role, has_privileged_membership: true },
				'APP_DATABASE_URL',
			),
		).toThrow(
			'APP_DATABASE_URL role application_runtime is a member of a privileged role (SUPERUSER or BYPASSRLS). Revoke direct and indirect memberships.',
		);
	});

	test('accepts any identifier PostgreSQL can store, always quoted, and quotes passwords', () => {
		for (const [name, quoted] of [
			['user', '"user"'],
			['order', '"order"'],
			['MyApp', '"MyApp"'],
			['123app', '"123app"'],
			['strata-app', '"strata-app"'],
			['a"b', '"a""b"'],
			["o'r", '"o\'r"'],
			['x'.repeat(POSTGRES_IDENTIFIER_MAX_BYTES), `"${'x'.repeat(63)}"`],
		] as const) {
			expect(assertPostgresIdentifier(name, 'role name')).toBe(name);
			expect(quoteSqlIdentifier(name)).toBe(quoted);
		}

		expect(() => assertPostgresIdentifier('', 'role name')).toThrow(
			'Refusing invalid Postgres role name: "".',
		);
		expect(() => quoteSqlIdentifier('a\0b')).toThrow('Refusing invalid Postgres identifier');
		// PostgreSQL would truncate a longer name: refused, naming the limit, never compared
		// later with the truncated name it would have stored.
		expect(() => assertPostgresIdentifier('c'.repeat(64), 'database name')).toThrow(
			`Postgres database name "${'c'.repeat(64)}" is 64 bytes long; PostgreSQL limits identifiers to 63 bytes and would truncate it. Choose a shorter name.`,
		);
		expect(() => quoteSqlIdentifier('é'.repeat(32))).toThrow('is 64 bytes long');
		expect(quoteSqlLiteral('dev-strata-app-change-me')).toBe("'dev-strata-app-change-me'");
		expect(quoteSqlLiteral("o'reilly")).toBe("'o''reilly'");
		expect(isPostgresUrl('sqlite:./app.sqlite')).toBe(false);
		expect(isPostgresUrl('mysql://app:secret@localhost/app')).toBe(false);
		expect(isPostgresUrl('not a url')).toBe(false);
		expect(postgresUrlUsername('postgresql://strata_app:secret@localhost/app')).toBe('strata_app');
		expect(postgresUrlUsername('')).toBeNull();
		expect(postgresUrlUsername('   ')).toBeNull();
		expect(postgresUrlUsername('postgres://localhost/app')).toBe('');
		expect(postgresUrlUsername('redis://root@localhost/app')).toBeNull();
	});

	test('requires a safe database name in the URL', () => {
		expect(() => postgresDatabaseNameFromUrl('not a url')).toThrow('not a valid URL');
		expect(() => postgresDatabaseNameFromUrl('postgresql://strata_app@localhost')).toThrow(
			'missing a database name',
		);
		expect(postgresDatabaseNameFromUrl('postgresql://strata_app@localhost/bad-name')).toBe(
			'bad-name',
		);
		expect(postgresDatabaseNameFromUrl('postgresql://strata_app@localhost/user')).toBe('user');
		expect(() =>
			postgresDatabaseNameFromUrl(`postgresql://strata_app@localhost/${'d'.repeat(64)}`),
		).toThrow('PostgreSQL limits identifiers to 63 bytes');
		expect(postgresDatabaseNameFromUrl('postgresql://strata_app@localhost/strata_db')).toBe(
			'strata_db',
		);
	});

	test('resolves the effective administrative destination without changing endpoint or credentials', () => {
		for (const name of ['app', 'app%5Fname', 'app name', 'Order']) {
			const runtime = `postgres://runtime:secret@pooler/${encodeURIComponent(name)}`;

			const resolved = new URL(
				resolvePostgresAdminUrl(
					runtime,
					'postgres://owner:admin@DIRECT:5432/postgres?sslmode=require',
				),
			);

			expect(postgresDatabaseNameFromUrl(resolved.href)).toBe(name);
			expect(resolved.hostname).toBe('DIRECT');
			expect(resolved.username).toBe('owner');
			expect(resolved.password).toBe('admin');
			expect(resolved.port).toBe('5432');
			expect(resolved.search).toBe('?sslmode=require');
			expect(resolvePostgresAdminUrl(runtime)).toBe(runtime);
		}
	});

	test('an explicit migration URL is the only candidate; without one, development guesses', () => {
		const runtimeUrl =
			'postgresql://strata_app:dev-strata-app-change-me@localhost:54329/strata_test';

		const migrationUrl = 'postgresql://admin:explicit@localhost:54329/strata_test';

		expect(postgresAdminUrls({ ...LOCAL, runtimeUrl, migrationUrl })).toEqual([migrationUrl]);
		expect(postgresAdminUrls({ ...LOCAL, runtimeUrl, migrationUrl: '  ' })).toEqual([
			'postgresql://postgres:dev-postgres-change-me@localhost:54329/strata_test',
		]);
		expect(POSTGRES_SUPERUSER_PASSWORD).toBe('dev-postgres-change-me');
		expect(POSTGRES_APP_ROLE).toBe('strata_app');
		expect(POSTGRES_APP_ROLE_PASSWORD).toBe('dev-strata-app-change-me');
	});

	test('the caller decides production, never the ambient APP_ENV', () => {
		const previous = process.env.APP_ENV;

		const runtimeUrl = 'postgresql://strata_app:secret@localhost:54329/strata_test';

		try {
			process.env.APP_ENV = 'production';
			expect(postgresAdminUrls({ runtimeUrl, production: false })).toHaveLength(1);
			process.env.APP_ENV = 'local';
			expect(postgresAdminUrls({ runtimeUrl, production: true })).toEqual([]);
		} finally {
			restoreEnvVar('APP_ENV', previous);
		}
	});

	test('a runtime URL that is not PostgreSQL yields no inferred admin candidate', () => {
		for (const runtimeUrl of ['mysql://app:secret@localhost/app', 'not a url', '']) {
			expect(postgresAdminUrls({ runtimeUrl, production: false })).toEqual([]);
		}

		expect(
			postgresAdminUrls({
				runtimeUrl: 'not a url',
				migrationUrl: 'postgresql://migration:explicit@localhost/app',
				production: false,
			}),
		).toEqual(['postgresql://migration:explicit@localhost/app']);
	});

	test('production never tries inferred development admin credentials', async () => {
		const runtimeUrl = 'postgresql://strata_app:private@localhost/production';

		const migrationUrl = 'postgresql://migration:explicit@localhost/production';

		const production = true;

		expect(postgresAdminUrls({ runtimeUrl, production })).toEqual([]);
		expect(postgresAdminUrls({ runtimeUrl, migrationUrl, production })).toEqual([migrationUrl]);
		expect(
			postgresAdminUrls({ runtimeUrl, production, superuserPassword: 'explicit-admin' }),
		).toEqual(['postgresql://postgres:explicit-admin@localhost/production']);
		await expect(
			openPostgresAdminConnection({ runtimeUrl, production, connect: () => fakeSql([]) }),
		).rejects.toThrow('Could not open a Postgres superuser connection');

		const tried: string[] = [];

		await expect(
			openPostgresAdminConnection({
				...LOCAL,
				runtimeUrl,
				migrationUrl,
				production,
				connect(url) {
					tried.push(url);

					return {
						async unsafe() {
							throw new Error('configured admin unavailable');
						},
					};
				},
			}),
		).rejects.toThrow(
			'Could not open an administrative PostgreSQL connection. Tried:\n- migration@localhost/production (MIGRATION_DATABASE_URL): configured admin unavailable',
		);
		expect(tried).toEqual([migrationUrl]);
	});

	test('system database paths are reserved for maintenance connections', async () => {
		for (const database of ['postgres', 'template0', 'tem%70late1']) {
			const runtimeUrl = `postgresql://runtime@db.local/${database}`;

			await expect(
				ensurePostgresDatabaseAndAppRole({
					runtimeUrl,
					production: false,
					connect() {
						throw new Error('provisioning must stop before connecting');
					},
				}),
			).rejects.toThrow('system database');

			expect(() => resolvePostgresAdminUrl('invalid runtime URL', runtimeUrl)).toThrow(
				'system database',
			);
		}

		expect(
			resolvePostgresAdminUrl(
				'postgresql://runtime@db.local/Postgres',
				'postgresql://owner@db.local/postgres',
			),
		).toBe('postgresql://owner@db.local/Postgres');
	});

	test('SQL creates the role idempotently and grants existing tables', () => {
		const sql = postgresAppRoleSql({ database: 'strata_db' });

		expect(sql).toContain('NOBYPASSRLS');
		expect(sql).toContain('already-existing volume');
		expect(sql).toContain('GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public');
		expect(sql).toContain('ALTER ROLE "strata_app" WITH LOGIN PASSWORD');
		expect(postgresAppRoleCreateSql()).toContain('CREATE ROLE "strata_app" LOGIN');
	});

	test('SQL reconciles existing and future runtime object ACLs before explicit DML grants', () => {
		const sql = postgresAppRoleSql({ database: 'strata_db', role: 'runtime_custom' });

		for (const [revoke, grant] of [
			[
				'REVOKE ALL PRIVILEGES ON ALL TABLES IN SCHEMA public FROM "runtime_custom";',
				'GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO "runtime_custom";',
			],
			[
				'REVOKE ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA public FROM "runtime_custom";',
				'GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO "runtime_custom";',
			],
			[
				'ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM "runtime_custom";',
				'ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO "runtime_custom";',
			],
			[
				'ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON SEQUENCES FROM "runtime_custom";',
				'ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO "runtime_custom";',
			],
		] as const) {
			expect(sql).toContain(revoke);
			expect(sql).toContain(grant);
			expect(sql.indexOf(revoke)).toBeLessThan(sql.indexOf(grant));
		}

		expect(sql).not.toContain('GRANT ALL');
		expect(sql).toContain('GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO "runtime_custom";');
	});

	test('SQL quotes reserved, uppercase and digit-leading database and role names', () => {
		const sql = postgresAppRoleSql({ database: 'user', role: 'Order', rls: true });

		expect(sql).toContain('GRANT CONNECT ON DATABASE "user" TO "Order";');
		expect(sql).toContain('CREATE ROLE "Order" LOGIN');
		expect(sql).toContain("WHERE rolname = 'Order'");
		expect(sql).toContain("FROM %I', target.relname, 'Order');");
		expect(postgresAppRoleSql({ database: '123app', role: 'o\'r"x' })).toContain(
			'GRANT CONNECT ON DATABASE "123app" TO "o\'r""x";',
		);
		expect(postgresAppRoleCreateSql({ role: "o'r" })).toContain("WHERE rolname = 'o''r'");
		expect(() => postgresAppRoleCreateSql({ role: 'x$strata_role$' })).toThrow(
			'cannot contain $strata_role$',
		);
		expect(() => postgresAppRoleSql({ database: 'db', role: 'x$strata_runtime_grants$' })).toThrow(
			'Refusing Postgres role name',
		);
		expect(() => postgresAppRoleSql({ database: 'd'.repeat(64) })).toThrow('63 bytes');
	});

	test('SQL revokes TEMPORARY on the database from PUBLIC and the runtime role', () => {
		for (const rls of [false, true]) {
			const sql = postgresAppRoleSql({ database: 'user', rls });

			expect(sql).toContain('REVOKE TEMPORARY ON DATABASE "user" FROM PUBLIC;');
			expect(sql).toContain('REVOKE TEMPORARY ON DATABASE "user" FROM "strata_app";');
		}
	});

	test('every RLS grant batch validates managed and manually shared relations', () => {
		expect(postgresAppRoleSql({ database: 'db', rls: true })).toContain('$strata_tenant_schema$');
		expect(
			postgresAppRoleSql({ database: 'db', rls: false, unisolatedTables: { exempt: [] } }),
		).not.toContain('$strata_tenant_schema$');

		const options = {
			runtimeGrants: { event_ids: { privileges: ['INSERT'] as const, shared: true } },
			unisolatedTables: { exempt: ['shared_lookup', "o'r"] },
		};

		const checked = postgresAppRoleSql({ database: 'db', rls: true, ...options });

		expect(checked.indexOf('$strata_tenant_schema$')).toBeGreaterThan(
			checked.indexOf('$strata_runtime_grants$;'),
		);

		const audit = postgresTenantSchemaProblemsSql(options);

		expect(audit).toContain(
			"'auth_saml_assertions', 'auth_saml_requests', 'framework_migrations', 'event_ids', 'shared_lookup', 'o''r'",
		);
		expect(audit).toContain('NOT r.forced AND NOT r.security_invoker');
		expect(audit).toContain("has_any_column_privilege(m.oid, r.oid, 'SELECT, INSERT, UPDATE')");
		expect(audit).toContain('unnest(f.conkey, f.confkey)');
		expect(audit).toContain('child_column = source.attnum AND parent_column = target.attnum');
	});

	test('RLS grants manage framework tables and the tables the application declares', () => {
		const framework = postgresAppRoleSql({ database: 'db', rls: true });

		expect(framework).toContain("WHEN 'framework_migrations' THEN 'SELECT'");
		expect(framework).toContain("WHEN 'tenant' THEN NULL");

		// Starter tables are the application's to declare.
		for (const table of ['users', 'subscription', 'webhooks', 'stripe_webhook_event']) {
			expect(framework).not.toContain(`'${table}'`);
		}

		const declared = postgresAppRoleSql({
			database: 'db',
			rls: true,
			runtimeGrants: {
				subscription: { privileges: ['SELECT'], forced: true },
				// Listed out of order and twice: rendered once, in canonical order.
				ledger: { privileges: ['DELETE', 'SELECT', 'SELECT'] },
				"o'r": null,
			},
		});

		expect(declared).toContain(
			"WHEN 'subscription' THEN CASE WHEN c.relrowsecurity AND c.relforcerowsecurity THEN 'SELECT' END",
		);
		expect(declared).toContain("WHEN 'ledger' THEN 'SELECT, DELETE'");
		expect(declared).toContain("WHEN 'o''r' THEN NULL");
		expect(declared).toContain("'subscription', 'ledger', 'o''r') OR");

		// Without RLS every table receives DML, so declarations do not apply.
		expect(
			postgresAppRoleSql({
				database: 'db',
				runtimeGrants: { ledger: { privileges: ['SELECT'] } },
			}),
		).not.toContain('ledger');
	});

	test('RLS grant declarations reject framework tables and malformed grants', () => {
		const render = (runtimeGrants: unknown) =>
			postgresAppRoleSql({
				database: 'db',
				rls: true,
				runtimeGrants: Object(runtimeGrants),
			});

		expect(() => render({ framework_migrations: { privileges: ['SELECT'] } })).toThrow(
			'Table "framework_migrations" is a framework table',
		);
		expect(() => render({ x$strata_runtime_grants$: null })).toThrow(
			'Refusing runtime grant table name',
		);
		expect(() => render({ x$strata_tenant_schema$: null })).toThrow(
			'Refusing runtime grant table name',
		);
		expect(() => render({ ['t'.repeat(64)]: null })).toThrow('63 bytes');

		for (const grant of [
			undefined,
			'SELECT',
			{},
			{ privileges: 'SELECT' },
			{ privileges: [] },
			{ privileges: ['TRUNCATE'] },
			{ privileges: ['SELECT'], forced: 'yes' },
			{ privileges: ['SELECT'], shared: 1 },
		]) {
			expect(() => render({ ledger: grant })).toThrow(
				'The runtime grant for table "ledger" must be null or { privileges, forced?, shared? }',
			);
		}
	});

	test('role warnings flag TEMPORARY without refusing startup', () => {
		const role = {
			rolname: 'strata_app',
			rolsuper: false,
			rolbypassrls: false,
			owns_rls_tables: false,
			has_privileged_membership: false,
		};

		expect(postgresRoleWarnings(role)).toEqual([]);
		expect(postgresRoleWarnings({ ...role, can_create_temp: false })).toEqual([]);
		const temp = { ...role, can_create_temp: true };

		assertPostgresRoleCannotBypassRls(temp);
		expect(postgresRoleWarnings(temp, 'APP_DATABASE_URL')).toEqual([
			'APP_DATABASE_URL role strata_app can create temporary tables in this database (TEMPORARY, usually through PUBLIC). Run the migrations, which revoke it, or REVOKE TEMPORARY ON DATABASE from PUBLIC and the role.',
		]);
	});

	test('opens an admin connection to the runtime database, not postgres/template1', async () => {
		const cluster = createFakeCluster(['strata_db']);

		const sql = await openPostgresAdminConnection({
			...LOCAL,
			runtimeUrl: 'postgresql://strata_app:secret@localhost/strata_db',
			migrationUrl: 'postgresql://postgres:dev-postgres-change-me@localhost/strata_db',
			connect: cluster.connect,
		});

		await sql.close?.();
		expect(cluster.tried[0]).toMatch(/\/strata_db$/);
		expect(cluster.tried.some((url) => /\/postgres$/.test(new URL(url).pathname))).toBe(false);
		expect(cluster.tried.some((url) => /\/template1$/.test(new URL(url).pathname))).toBe(false);
	});

	test('fails closed when every admin candidate fails, reporting each failure', async () => {
		const failure = openPostgresAdminConnection({
			...LOCAL,
			...LOCAL,
			runtimeUrl: 'postgresql://strata_app:secret@localhost/strata_db',
			connect: () => ({
				async unsafe() {
					throw new Error('password authentication failed');
				},
			}),
		});

		await expect(failure).rejects.toBeInstanceOf(AggregateError);
		await expect(failure).rejects.toThrow(
			[
				'Could not open an administrative PostgreSQL connection. Tried:',
				'- postgres@localhost/strata_db (the development superuser password): password authentication failed',
			].join('\n'),
		);
		await failure.catch((error: AggregateError) => {
			expect(error.errors).toEqual([new Error('password authentication failed')]);
			expect(error.message).not.toContain('dev-postgres-change-me');
			expect(error.message).not.toContain('secret');
		});
		await expect(
			openPostgresAdminConnection({
				...LOCAL,
				...LOCAL,
				runtimeUrl: 'postgresql://strata_app:secret@localhost/strata_db',
				connect: () => ({
					async unsafe() {
						throw { code: 'not an Error' };
					},
				}),
			}),
		).rejects.toThrow('(the development superuser password): unknown error');
	});

	test('an explicit MIGRATION_DATABASE_URL that fails is reported, never replaced by guessed credentials', async () => {
		const tried: string[] = [];

		const warnings: string[] = [];

		await expect(
			openPostgresAdminConnection({
				...LOCAL,
				...LOCAL,
				runtimeUrl: 'postgresql://strata_app:secret@db.internal:5432/strata_db',
				migrationUrl: 'postgresql://weird_admin:WrongPw@db.internal:5432/strata_db',
				warn: (message) => warnings.push(message),
				connect(url) {
					tried.push(url);

					return {
						async unsafe() {
							throw new Error('password authentication failed for user "weird_admin"');
						},
					};
				},
			}),
		).rejects.toThrow(
			'- weird_admin@db.internal:5432/strata_db (MIGRATION_DATABASE_URL): password authentication failed for user "weird_admin"',
		);
		expect(tried).toEqual(['postgresql://weird_admin:WrongPw@db.internal:5432/strata_db']);
		expect(warnings).toEqual([]);
	});

	test('a guessed development credential that opens the connection is reported', async () => {
		const warnings: string[] = [];

		const cluster = createFakeCluster(['strata_db']);

		const sql = await openPostgresAdminConnection({
			...LOCAL,
			...LOCAL,
			runtimeUrl: 'postgresql://strata_app:secret@localhost/strata_db',
			connect: cluster.connect,
			warn: (message) => warnings.push(message),
		});

		await sql.close?.();
		expect(warnings).toEqual([
			'MIGRATION_DATABASE_URL is not set; administrative changes use postgres@localhost/strata_db with the development superuser password. Set MIGRATION_DATABASE_URL to choose the migration credential explicitly.',
		]);
		const explicit: string[] = [];

		await (
			await openPostgresAdminConnection({
				...LOCAL,
				...LOCAL,
				runtimeUrl: 'postgresql://strata_app:secret@localhost/strata_db',
				superuserPassword: 'configured',
				connect: cluster.connect,
				warn: (message) => explicit.push(message),
			})
		).close?.();
		expect(explicit).toEqual([]);
	});

	test('creates a missing database on a maintenance DB then GRANTs on the target', async () => {
		const cluster = createFakeCluster([]);

		const previous = process.env.STRATA_APP_PASSWORD;

		// The password comes from the caller, never from the ambient environment.
		process.env.STRATA_APP_PASSWORD = 'ambient-app-secret';
		try {
			await ensurePostgresDatabaseAndAppRole({
				...LOCAL,
				runtimeUrl: 'postgresql://strata_app:secret@localhost/newdb',
				migrationUrl: 'postgresql://postgres:dev-postgres-change-me@localhost/postgres',
				connect: cluster.connect,
			});
			expect(cluster.calls.some((line) => line.includes('ambient-app-secret'))).toBe(false);
			expect(cluster.calls.some((line) => line.includes(`'${POSTGRES_APP_ROLE_PASSWORD}'`))).toBe(
				true,
			);
			expect(
				cluster.calls.some(
					(line) => line.includes('CREATE DATABASE "newdb"') && line.includes('@/postgres'),
				),
			).toBe(true);
			expect(cluster.calls.some((line) => line.includes('CREATE ROLE'))).toBe(true);
			expect(
				cluster.calls.some(
					(line) =>
						line.includes('GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES') &&
						line.includes('@/newdb'),
				),
			).toBe(true);
		} finally {
			restoreEnvVar('STRATA_APP_PASSWORD', previous);
		}
	});

	test('skips CREATE DATABASE when the name already exists', async () => {
		const cluster = createFakeCluster(['strata_db']);

		await ensurePostgresDatabaseAndAppRole({
			...LOCAL,
			runtimeUrl: 'postgresql://strata_app:secret@localhost/strata_db',
			connect: cluster.connect,
		});
		expect(cluster.calls.some((line) => line.startsWith('CREATE DATABASE '))).toBe(false);
		await expect(
			ensurePostgresDatabaseAndAppRole({
				production: true,
				runtimeUrl: 'postgresql://strata_app:secret@localhost/strata_db',
				migrationUrl: 'postgresql://postgres:x@localhost/strata_db',
				connect: cluster.connect,
			}),
		).rejects.toThrow('Set an explicit runtime role password for production/staging provisioning.');
	});

	test('inspects the live role and rejects bypass capabilities', async () => {
		const allowed = await inspectCurrentPostgresRole(fakeSql([]));

		expect(allowed).toEqual({
			rolname: 'strata_app',
			rolsuper: false,
			rolbypassrls: false,
			owns_rls_tables: false,
			has_privileged_membership: false,
		});
		assertPostgresRoleCannotBypassRls(allowed, 'APP_DATABASE_URL');
		expect(() =>
			assertPostgresRoleCannotBypassRls({ ...allowed, owns_rls_tables: 0 } as never),
		).toThrow(/could not inspect/);
		expect(() =>
			assertPostgresRoleCannotBypassRls({
				...allowed,
				has_privileged_membership: 'false',
			} as never),
		).toThrow(/could not inspect/);
		expect(() => assertPostgresRoleCannotBypassRls(null)).toThrow(/could not inspect/);
		expect(() =>
			assertPostgresRoleCannotBypassRls(
				{
					rolname: 'deploy',
					rolsuper: true,
					rolbypassrls: false,
					owns_rls_tables: false,
					has_privileged_membership: false,
				},
				'DATABASE_URL',
			),
		).toThrow(/role deploy is rolsuper or rolbypassrls/);
		expect(() =>
			assertPostgresRoleCannotBypassRls({
				rolname: 'app',
				rolsuper: false,
				rolbypassrls: true,
				owns_rls_tables: false,
				has_privileged_membership: false,
			}),
		).toThrow(/role app is rolsuper or rolbypassrls/);
	});

	test('grantPostgresAppRolePrivileges is a separate repeatable GRANT path', async () => {
		const calls: string[] = [];

		await grantPostgresAppRolePrivileges(fakeSql(calls), { database: 'strata_db' });
		expect(calls.some((line) => line.includes('GRANT CONNECT ON DATABASE "strata_db"'))).toBe(true);
		expect(calls).toHaveLength(1);
		expect(calls[0]).toContain('pg_advisory_xact_lock');
		expect(calls[0]).not.toContain('pg_authid');
		expect(calls[0]).not.toContain('ALTER ROLE');
		const full = postgresAppRoleSql({ database: 'strata_db' });

		expect(full.indexOf('pg_advisory_xact_lock')).toBeLessThan(
			full.indexOf('LOCK TABLE pg_catalog.pg_authid'),
		);
		await ensurePostgresAppRole(fakeSql(calls), { database: 'strata_db' });
	});

	test('reruns GRANT on an already-existing database without CREATE DATABASE', async () => {
		const cluster = createFakeCluster(['strata_db']);

		await ensurePostgresDatabaseAndAppRole({
			...LOCAL,
			runtimeUrl: 'postgresql://strata_app:secret@localhost/strata_db',
			connect: cluster.connect,
		});
		expect(cluster.calls.some((line) => line.startsWith('CREATE DATABASE '))).toBe(false);
		expect(
			cluster.calls.some((line) =>
				line.includes('GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES'),
			),
		).toBe(true);
		expect(ensureFromEnableTenantRls).toBe(ensurePostgresDatabaseAndAppRole);
	});

	test('lists only the migration URL when the runtime URL is not Postgres', () => {
		const urls = postgresAdminUrls({
			...LOCAL,
			runtimeUrl: 'mysql://app:secret@localhost/app',
			migrationUrl: 'postgresql://postgres:dev-postgres-change-me@localhost/strata_db',
		});

		expect(urls).toEqual(['postgresql://postgres:dev-postgres-change-me@localhost/strata_db']);
	});

	test('refuses administrative SQL on a misdirected connection', async () => {
		const calls: string[] = [];

		await expect(
			dropPostgresTablesAsAdmin(['notes'], {
				...LOCAL,
				runtimeUrl: 'postgresql://strata_app:secret@localhost/requested',
				connect: () => fakeSql(calls),
			}),
		).rejects.toThrow('different database');
		expect(calls.some((query) => query.startsWith('DROP'))).toBe(false);
		expect(calls).toContain('close');
	});
	test('uses Bun.SQL when no connect override is provided', async () => {
		await expect(
			openPostgresAdminConnection({
				...LOCAL,
				runtimeUrl: 'postgresql://strata_app:secret@127.0.0.1:1/strata_db',
			}),
		).rejects.toThrow();
	});

	test('refuses an unparseable admin URL before connecting', async () => {
		const tried: string[] = [];

		await expect(
			openPostgresAdminConnection({
				...LOCAL,
				runtimeUrl: 'mysql://app:secret@localhost/app',
				migrationUrl: '::::',
				connect: (url) => {
					tried.push(url);

					return {
						async unsafe() {
							throw new Error('ping failed');
						},
					};
				},
			}),
		).rejects.toThrow('administrative database URL must be a PostgreSQL URL');
		expect(tried).toEqual([]);
	});

	test('inspectCurrentPostgresRole returns null when pg_roles is empty', async () => {
		const sql: PostgresSql = {
			async unsafe() {
				return [];
			},
		};

		expect(await inspectCurrentPostgresRole(sql)).toBeNull();
	});

	test('dropPostgresTablesAsAdmin drops as the superuser on the app database', async () => {
		const cluster = createFakeCluster(['strata_db']);

		await dropPostgresTablesAsAdmin(['notes', 'users'], {
			...LOCAL,
			runtimeUrl: 'postgresql://strata_app:secret@localhost/strata_db',
			migrationUrl: 'postgresql://postgres:dev-postgres-change-me@localhost/strata_db',
			connect: cluster.connect,
		});
		expect(cluster.tried[0]).toMatch(/\/strata_db$/);
		expect(
			cluster.calls.some((line) => line.includes('DROP TABLE IF EXISTS "notes" CASCADE')),
		).toBe(true);
		expect(
			cluster.calls.some((line) => line.includes('DROP TABLE IF EXISTS "users" CASCADE')),
		).toBe(true);
	});

	test('dropPostgresTablesAsAdmin rejects invalid table names before connecting', async () => {
		const tried: string[] = [];

		await expect(
			dropPostgresTablesAsAdmin(['notes', 't'.repeat(64)], {
				...LOCAL,
				runtimeUrl: 'postgresql://strata_app:secret@localhost/strata_db',
				connect: (url) => {
					tried.push(url);

					return fakeSql([]);
				},
			}),
		).rejects.toThrow('Postgres table name');
		expect(tried).toEqual([]);
	});

	test('dropPostgresTablesAsAdmin still closes when DROP throws', async () => {
		const sql: PostgresSql = {
			async unsafe<T>(query: string) {
				if (query === 'SELECT current_database() AS name') {
					return [{ name: 'strata_db' }] as T[];
				}

				throw new Error('cannot drop');
			},
		};

		await expect(
			dropPostgresTablesAsAdmin(['notes'], {
				...LOCAL,
				runtimeUrl: 'postgresql://strata_app:secret@localhost/strata_db',
				connect: () => sql,
			}),
		).rejects.toThrow('cannot drop');
	});

	test('ignores close failures after a successful DROP', async () => {
		await dropPostgresTablesAsAdmin(['notes'], {
			...LOCAL,
			runtimeUrl: 'postgresql://strata_app:secret@localhost/strata_db',
			connect: () => ({
				async unsafe<T>(query: string) {
					if (query === POSTGRES_SERVER_VERSION_SQL) {
						return [supportedVersion] as T[];
					}

					if (query === 'SELECT current_database() AS name') {
						return [{ name: 'strata_db' }] as T[];
					}

					return [];
				},
				async close() {
					throw new Error('close failed');
				},
			}),
		});
	});

	test('a candidate whose ping fails is closed and reported, even when closing fails', async () => {
		let closes = 0;

		await expect(
			openPostgresAdminConnection({
				...LOCAL,
				runtimeUrl: 'postgresql://strata_app:secret@localhost/strata_db',
				connect: () => ({
					async unsafe<T>(query: string) {
						if (query === POSTGRES_SERVER_VERSION_SQL) {
							return [supportedVersion] as T[];
						}

						if (query === 'SELECT current_database() AS name') {
							throw new Error('ping failed');
						}

						return [];
					},
					async close() {
						closes += 1;
						throw new Error('close after failed ping');
					},
				}),
			}),
		).rejects.toThrow('(the development superuser password): ping failed');
		expect(closes).toBe(1);
	});

	test('rewrites a postgres migration URL when the runtime URL is not Postgres', async () => {
		const cluster = createFakeCluster(['strata_db']);

		const sql = await openPostgresAdminConnection({
			...LOCAL,
			runtimeUrl: 'mysql://app:secret@localhost/app',
			migrationUrl: 'postgresql://postgres:dev-postgres-change-me@localhost/strata_db',
			connect: cluster.connect,
		});

		await sql.close?.();
		expect(cluster.tried[0]).toMatch(/\/strata_db$/);
	});

	test('rejects non-postgres and unparseable administrative targets before connecting', async () => {
		const tried: string[] = [];

		await expect(
			openPostgresAdminConnection({
				...LOCAL,
				runtimeUrl: 'postgresql://strata_app:secret@localhost/strata_db',
				migrationUrl: 'http://localhost/not-pg',
				connect: (url) => {
					tried.push(url);

					return fakeSql([], { failPing: true });
				},
			}),
		).rejects.toThrow('administrative database URL must be a PostgreSQL URL');
		expect(tried).toEqual([]);

		const unparseable: string[] = [];

		await expect(
			openPostgresAdminConnection({
				...LOCAL,
				runtimeUrl: 'postgresql://strata_app:secret@localhost/strata_db',
				migrationUrl: '::::',
				connect: (url) => {
					unparseable.push(url);

					return fakeSql([], { failPing: true });
				},
			}),
		).rejects.toThrow('administrative database URL must be a PostgreSQL URL');
		expect(unparseable).toEqual([]);
	});
});

test('invalid administrative usernames and database escape sequences never leak credentials', async () => {
	const connect = () => fakeSql([], { failPing: true });

	await expect(
		openPostgresAdminConnection({
			...LOCAL,
			runtimeUrl: 'postgres://app@localhost/shop',
			migrationUrl: 'postgres://%ff:private@localhost/shop',
			connect,
		}),
	).rejects.toThrow('an unparsable URL');
	expect(() => postgresDatabaseNameFromUrl('postgres://app:private@localhost/%ff')).toThrow(
		/^DATABASE_URL is not a valid URL\.$/,
	);
	for (const migrationUrl of ['https://localhost/db', '::::']) {
		let attempts = 0;

		await expect(
			ensurePostgresDatabaseAndAppRole({
				...LOCAL,
				runtimeUrl: 'postgres://app@localhost/shop',
				migrationUrl,
				connect: () => {
					attempts++;

					return connect();
				},
			}),
		).rejects.toThrow('administrative database URL must be a PostgreSQL URL');
		expect(attempts).toBe(0);
	}
});
