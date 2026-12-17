import { describe, expect, test } from 'bun:test';

import { ensurePostgresDatabaseAndAppRole as ensureFromEnableTenantRls } from '../../src/core/tenant/enableTenantRls.ts';
import {
	assertPostgresRoleCannotBypassRls,
	assertSafeSqlIdentifier,
	dropPostgresTablesAsAdmin,
	ensurePostgresAppRole,
	ensurePostgresDatabaseAndAppRole,
	grantPostgresAppRolePrivileges,
	inspectCurrentPostgresRole,
	isPostgresUrl,
	openPostgresAdminConnection,
	POSTGRES_APP_ROLE,
	POSTGRES_APP_ROLE_PASSWORD,
	POSTGRES_SUPERUSER_PASSWORD,
	postgresAdminUrls,
	postgresAppRoleCreateSql,
	postgresAppRoleSql,
	postgresDatabaseNameFromUrl,
	type PostgresSql,
	postgresUrlUsername,
	quoteSqlLiteral,
} from '../../src/core/tenant/postgresAppRole.ts';
import { restoreEnvVar } from '../helpers/restoreEnv';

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
	test('rejects unsafe identifiers and quotes passwords', () => {
		expect(() => assertSafeSqlIdentifier('strata-app', 'role name')).toThrow(
			/unsafe Postgres role name/,
		);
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
		expect(() => postgresDatabaseNameFromUrl('postgresql://strata_app@localhost/bad-name')).toThrow(
			'unsafe Postgres database name',
		);
		expect(postgresDatabaseNameFromUrl('postgresql://strata_app@localhost/strata_db')).toBe(
			'strata_db',
		);
	});

	test('lists migration URL then compose and legacy superuser URLs', () => {
		const urls = postgresAdminUrls({
			runtimeUrl: 'postgresql://strata_app:dev-strata-app-change-me@localhost:54329/strata_test',
			migrationUrl: 'postgresql://postgres:dev-postgres-change-me@localhost:54329/strata_test',
		});

		expect(urls[0]).toContain('postgres:dev-postgres-change-me');
		expect(urls.some((url) => /:\/\/postgres:postgres@/.test(url))).toBe(true);
		expect(urls.some((url) => url.includes('strata_app'))).toBe(false);
		expect(POSTGRES_SUPERUSER_PASSWORD).toBe('dev-postgres-change-me');
		expect(POSTGRES_APP_ROLE).toBe('strata_app');
		expect(POSTGRES_APP_ROLE_PASSWORD).toBe('dev-strata-app-change-me');
	});

	test('omits the legacy postgres password when APP_ENV is production', () => {
		const previous = process.env.APP_ENV;

		process.env.APP_ENV = 'production';
		try {
			const urls = postgresAdminUrls({
				runtimeUrl: 'postgresql://strata_app:dev-strata-app-change-me@localhost:54329/strata_test',
				migrationUrl: 'postgresql://postgres:dev-postgres-change-me@localhost:54329/strata_test',
			});

			expect(urls.some((url) => /:\/\/postgres:postgres@/.test(url))).toBe(false);
		} finally {
			restoreEnvVar('APP_ENV', previous);
		}
	});

	test('production/staging never try inferred development admin credentials', async () => {
		const previous = process.env.APP_ENV;

		try {
			for (const mode of ['production', 'staging']) {
				process.env.APP_ENV = mode;
				const runtimeUrl = 'postgresql://strata_app:private@localhost/production';

				const migrationUrl = 'postgresql://migration:explicit@localhost/production';

				expect(postgresAdminUrls({ runtimeUrl })).toEqual([]);
				expect(postgresAdminUrls({ runtimeUrl, migrationUrl })).toEqual([migrationUrl]);
				expect(postgresAdminUrls({ runtimeUrl, superuserPassword: 'explicit-admin' })).toEqual([
					'postgresql://postgres:explicit-admin@localhost/production',
				]);
				const tried: string[] = [];

				await expect(
					openPostgresAdminConnection({
						runtimeUrl,
						migrationUrl,
						connect(url) {
							tried.push(url);

							return {
								async unsafe() {
									throw new Error('configured admin unavailable');
								},
							};
						},
					}),
				).rejects.toThrow('configured admin unavailable');
				expect(tried).toEqual([migrationUrl]);
			}
		} finally {
			restoreEnvVar('APP_ENV', previous);
		}
	});

	test('SQL creates the role idempotently and grants existing tables', () => {
		const sql = postgresAppRoleSql({ database: 'strata_db' });

		expect(sql).toContain('NOBYPASSRLS');
		expect(sql).toContain('already-existing volume');
		expect(sql).toContain('GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public');
		expect(sql).toContain('ALTER ROLE strata_app WITH LOGIN PASSWORD');
		expect(postgresAppRoleCreateSql()).toContain('CREATE ROLE strata_app LOGIN');
	});

	test('SQL reconciles existing and future runtime object ACLs before explicit DML grants', () => {
		const sql = postgresAppRoleSql({ database: 'strata_db', role: 'runtime_custom' });

		for (const [revoke, grant] of [
			[
				'REVOKE ALL PRIVILEGES ON ALL TABLES IN SCHEMA public FROM runtime_custom;',
				'GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO runtime_custom;',
			],
			[
				'REVOKE ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA public FROM runtime_custom;',
				'GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO runtime_custom;',
			],
			[
				'ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM runtime_custom;',
				'ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO runtime_custom;',
			],
			[
				'ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON SEQUENCES FROM runtime_custom;',
				'ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO runtime_custom;',
			],
		] as const) {
			expect(sql).toContain(revoke);
			expect(sql).toContain(grant);
			expect(sql.indexOf(revoke)).toBeLessThan(sql.indexOf(grant));
		}

		expect(sql).not.toContain('GRANT ALL');
		expect(sql).toContain('GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO runtime_custom;');
	});

	test('opens an admin connection to the runtime database, not postgres/template1', async () => {
		const cluster = createFakeCluster(['strata_db']);

		const sql = await openPostgresAdminConnection({
			runtimeUrl: 'postgresql://strata_app:secret@localhost/strata_db',
			migrationUrl: 'postgresql://postgres:dev-postgres-change-me@localhost/strata_db',
			connect: cluster.connect,
		});

		await sql.close?.();
		expect(cluster.tried[0]).toMatch(/\/strata_db$/);
		expect(cluster.tried.some((url) => /\/postgres$/.test(new URL(url).pathname))).toBe(false);
		expect(cluster.tried.some((url) => /\/template1$/.test(new URL(url).pathname))).toBe(false);
	});

	test('fails closed when every admin candidate fails', async () => {
		await expect(
			openPostgresAdminConnection({
				runtimeUrl: 'postgresql://strata_app:secret@localhost/strata_db',
				connect: () => ({
					async unsafe() {
						throw 'not-an-error';
					},
				}),
			}),
		).rejects.toThrow('Could not open a Postgres superuser connection');
	});

	test('creates a missing database on a maintenance DB then GRANTs on the target', async () => {
		const cluster = createFakeCluster([]);

		const previous = process.env.STRATA_APP_PASSWORD;

		process.env.STRATA_APP_PASSWORD = 'custom-app-secret';
		try {
			await ensurePostgresDatabaseAndAppRole({
				runtimeUrl: 'postgresql://strata_app:secret@localhost/newdb',
				migrationUrl: 'postgresql://postgres:dev-postgres-change-me@localhost/postgres',
				connect: cluster.connect,
			});
			expect(cluster.calls.some((line) => line.includes('CREATE DATABASE newdb'))).toBe(true);
			expect(
				cluster.calls.some(
					(line) => line.includes('CREATE DATABASE newdb') && line.includes('@/postgres'),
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
			runtimeUrl: 'postgresql://strata_app:secret@localhost/strata_db',
			connect: cluster.connect,
		});
		expect(cluster.calls.some((line) => line.startsWith('CREATE DATABASE '))).toBe(false);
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
		expect(calls.some((line) => line.includes('GRANT CONNECT ON DATABASE strata_db'))).toBe(true);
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
			runtimeUrl: 'mysql://app:secret@localhost/app',
			migrationUrl: 'postgresql://postgres:dev-postgres-change-me@localhost/strata_db',
		});

		expect(urls).toEqual(['postgresql://postgres:dev-postgres-change-me@localhost/strata_db']);
	});

	test('refuses administrative SQL on a misdirected connection', async () => {
		const calls: string[] = [];

		await expect(
			dropPostgresTablesAsAdmin(['notes'], {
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
				runtimeUrl: 'postgresql://strata_app:secret@127.0.0.1:1/strata_db',
			}),
		).rejects.toThrow();
	});

	test('falls back to the raw admin URL when it is not parseable', async () => {
		const tried: string[] = [];

		await expect(
			openPostgresAdminConnection({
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
		).rejects.toThrow('ping failed');
		expect(tried).toEqual(['::::']);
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
			runtimeUrl: 'postgresql://strata_app:secret@localhost/strata_db',
			migrationUrl: 'postgresql://postgres:dev-postgres-change-me@localhost/strata_db',
			connect: cluster.connect,
		});
		expect(cluster.tried[0]).toMatch(/\/strata_db$/);
		expect(cluster.calls.some((line) => line.includes('DROP TABLE IF EXISTS notes CASCADE'))).toBe(
			true,
		);
		expect(cluster.calls.some((line) => line.includes('DROP TABLE IF EXISTS users CASCADE'))).toBe(
			true,
		);
	});

	test('dropPostgresTablesAsAdmin rejects unsafe table names before connecting', async () => {
		const tried: string[] = [];

		await expect(
			dropPostgresTablesAsAdmin(['notes;drop'], {
				runtimeUrl: 'postgresql://strata_app:secret@localhost/strata_db',
				connect: (url) => {
					tried.push(url);

					return fakeSql([]);
				},
			}),
		).rejects.toThrow(/unsafe Postgres table name/);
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
				runtimeUrl: 'postgresql://strata_app:secret@localhost/strata_db',
				connect: () => sql,
			}),
		).rejects.toThrow('cannot drop');
	});

	test('ignores close failures after a successful DROP', async () => {
		await dropPostgresTablesAsAdmin(['notes'], {
			runtimeUrl: 'postgresql://strata_app:secret@localhost/strata_db',
			connect: () => ({
				async unsafe<T>(query: string) {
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

	test('skips a failed ping candidate and uses the next admin URL', async () => {
		let pings = 0;

		const sql = await openPostgresAdminConnection({
			runtimeUrl: 'postgresql://strata_app:secret@localhost/strata_db',
			connect: () => ({
				async unsafe<T>(query: string) {
					if (query === 'SELECT current_database() AS name') {
						pings += 1;

						if (pings === 1) {
							throw new Error('first ping failed');
						}

						return [{ name: 'strata_db' }] as T[];
					}

					return [];
				},
				async close() {
					if (pings === 1) {
						throw new Error('close after failed ping');
					}
				},
			}),
		});

		expect(pings).toBe(2);
		await sql.close?.();
	});

	test('rewrites a postgres migration URL when the runtime URL is not Postgres', async () => {
		const cluster = createFakeCluster(['strata_db']);

		const sql = await openPostgresAdminConnection({
			runtimeUrl: 'mysql://app:secret@localhost/app',
			migrationUrl: 'postgresql://postgres:dev-postgres-change-me@localhost/strata_db',
			connect: cluster.connect,
		});

		await sql.close?.();
		expect(cluster.tried[0]).toMatch(/\/strata_db$/);
	});

	test('skips non-postgres and unparseable admin URLs when rewriting the target database', async () => {
		const tried: string[] = [];

		const sql = await openPostgresAdminConnection({
			runtimeUrl: 'postgresql://strata_app:secret@localhost/strata_db',
			migrationUrl: 'http://localhost/not-pg',
			connect: (url) => {
				tried.push(url);

				return fakeSql([], { failPing: url.startsWith('http://') || url.includes('::::') });
			},
		});

		await sql.close?.();
		expect(tried).toContain('http://localhost/not-pg');
		expect(tried.some((url) => url.includes('/strata_db'))).toBe(true);

		const unparseable: string[] = [];

		const recovered = await openPostgresAdminConnection({
			runtimeUrl: 'postgresql://strata_app:secret@localhost/strata_db',
			migrationUrl: '::::',
			connect: (url) => {
				unparseable.push(url);

				return fakeSql([], { failPing: url === '::::' });
			},
		});

		await recovered.close?.();
		expect(unparseable).toContain('::::');
	});
});
