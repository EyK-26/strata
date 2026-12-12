import { afterEach, describe, expect, test } from 'bun:test';

import { createBunSqlPool } from '@getstrata/core/database/bunSql';

import { databaseNamedInUrl } from '../../src/core/database/postgresNative';
import { createDatabaseConnection } from '../../src/db/connection/createConnection';

const ambient = { PGDATABASE: process.env.PGDATABASE, PG_DATABASE: process.env.PG_DATABASE };

afterEach(() => {
	for (const [key, value] of Object.entries(ambient)) {
		if (value === undefined) {
			delete process.env[key];
		} else {
			process.env[key] = value;
		}
	}
});

describe('explicit Bun SQL pool constructor', () => {
	test('createBunSqlPool requires a url', () => {
		expect(() => createBunSqlPool({ url: '' })).toThrow('DATABASE_URL is not configured');
	});

	test('createBunSqlPool returns a Bun SQL client', async () => {
		const sql = createBunSqlPool({
			url: 'postgres://postgres:postgres@127.0.0.1:1/strata_pool_test',
			max: 2,
			idleTimeout: 5,
			maxLifetime: 30,
			connectionTimeout: 1,
		});

		expect(typeof sql.unsafe).toBe('function');
		await sql.close();
	});

	test('createBunSqlPool uses pool defaults when options are omitted', async () => {
		const sql = createBunSqlPool({
			url: 'postgres://postgres:postgres@127.0.0.1:1/strata_pool_defaults',
		});

		expect(typeof sql.unsafe).toBe('function');
		await sql.close();
	});
});

describe('pools connect to the database the URL names', () => {
	const url = 'postgres://postgres:postgres@127.0.0.1:1/wanted_test';

	const pools = {
		createBunSqlPool: (target: string) => createBunSqlPool({ url: target, connectionTimeout: 1 }),
		createDatabaseConnection: (target: string) =>
			createDatabaseConnection({
				url: target,
				poolMax: 1,
				idleTimeoutSeconds: 1,
				maxLifetimeSeconds: 1,
				connectionTimeoutSeconds: 1,
			}),
	};

	for (const [name, create] of Object.entries(pools)) {
		test(`${name} ignores ambient PGDATABASE and PG_DATABASE`, async () => {
			process.env.PGDATABASE = 'ambient_pgdatabase';
			process.env.PG_DATABASE = 'ambient_pg_database';
			const sql = create(url);

			expect(sql.options.database).toBe('wanted_test');
			await sql.close();
		});

		test(`${name} ignores a dbname query parameter`, async () => {
			const sql = create(`${url}?dbname=other_test`);

			expect(sql.options.database).toBe('wanted_test');
			await sql.close();
		});
	}

	test('databaseNamedInUrl decodes the path of a postgres URL and names nothing otherwise', () => {
		expect(databaseNamedInUrl('postgres://host/app%5Ftest')).toBe('app_test');
		expect(databaseNamedInUrl('postgresql://host:5432/app')).toBe('app');
		expect(databaseNamedInUrl('postgres:///app')).toBe('app');
		expect(databaseNamedInUrl('postgres://host/')).toBeUndefined();
		expect(databaseNamedInUrl('postgres://host')).toBeUndefined();
		expect(databaseNamedInUrl('not a url')).toBeUndefined();
		// Bun reads these forms itself; `new URL` would see `localhost:` as the scheme.
		expect(databaseNamedInUrl('localhost:5432/app')).toBeUndefined();
		expect(databaseNamedInUrl('mysql://host/app')).toBeUndefined();
	});

	test('a scheme-less URL keeps the database Bun reads from it', async () => {
		const sql = createBunSqlPool({ url: 'localhost:1/app_test', connectionTimeout: 1 });

		expect(sql.options.database).toBe('app_test');
		await sql.close();
	});

	test('a path that is not valid percent-encoding is refused, not replaced from the environment', () => {
		process.env.PGDATABASE = 'ambient_pgdatabase';
		expect(() => databaseNamedInUrl('postgres://host/app%E0')).toThrow('invalid percent-encoding');
		expect(() => createBunSqlPool({ url: 'postgres://host/app%E0' })).toThrow(
			'invalid percent-encoding',
		);
	});
});
