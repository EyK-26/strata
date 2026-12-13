import { afterEach, beforeEach, describe, expect, test } from 'bun:test';

import { createBunSqlPool } from '@getstrata/core/database/bunSql';

import {
	databaseNamedInUrl,
	postgresUrlOptions,
	resolveNativePostgresOptions,
} from '../../src/core/database/postgresNative';
import { createDatabaseConnection } from '../../src/db/connection/createConnection';

const ambient = {
	PGDATABASE: process.env.PGDATABASE,
	PG_DATABASE: process.env.PG_DATABASE,
	PGUSER: process.env.PGUSER,
	PGPASSWORD: process.env.PGPASSWORD,
};

// Bun reads these for any URL the pools leave to it, so each test starts without them.
beforeEach(() => {
	for (const key of Object.keys(ambient)) {
		delete process.env[key];
	}
});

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

		test(`${name} refuses a URL of only whitespace`, () => {
			expect(() => create(' \n')).toThrow('DATABASE_URL is not configured');
		});

		test(`${name} ignores whitespace around the URL, as Bun does`, async () => {
			process.env.PGDATABASE = 'ambient_pgdatabase';
			const sql = create(` \t${url}\n`);

			expect(sql.options.hostname).toBe('127.0.0.1');
			expect(sql.options.port).toBe(1);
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
		expect(databaseNamedInUrl('POSTGRESQL://host/app')).toBe('app');
		expect(databaseNamedInUrl(' postgresql://db/app\n')).toBe('app');
		expect(databaseNamedInUrl('postgres://host/')).toBeUndefined();
		expect(databaseNamedInUrl('postgres://host')).toBeUndefined();
		expect(databaseNamedInUrl('not a url')).toBeUndefined();
		// Bun reads these forms itself; `new URL` would see `localhost:` as the scheme.
		expect(databaseNamedInUrl('localhost:5432/app')).toBeUndefined();
		expect(databaseNamedInUrl('mysql://host/app')).toBeUndefined();
		// A postgres URL that `new URL` cannot parse is left to Bun, which reports it.
		expect(databaseNamedInUrl('postgres://host:abc/app')).toBeUndefined();
		expect(databaseNamedInUrl('postgresql://[host/app')).toBeUndefined();
	});

	// `new URL` reads `postgres:5432/app` as the scheme `postgres:`; Bun reads the host `postgres`,
	// the name of the compose service.
	for (const host of ['localhost', 'postgres', 'postgresql']) {
		test(`databaseNamedInUrl leaves ${host}:5432/app to Bun`, () => {
			expect(databaseNamedInUrl(`${host}:5432/app_test`)).toBeUndefined();
		});

		for (const [name, create] of Object.entries(pools)) {
			test(`${name} keeps Bun's reading of ${host}:5432/app_test`, async () => {
				const sql = create(`${host}:5432/app_test`);

				expect(sql.options.hostname).toBe(host);
				expect(sql.options.port).toBe(5432);
				expect(sql.options.database).toBe('app_test');
				await sql.close();
			});
		}
	}

	test('a path that is not valid percent-encoding is refused, not replaced from the environment', () => {
		process.env.PGDATABASE = 'ambient_pgdatabase';
		expect(() => databaseNamedInUrl('postgres://host/app%E0')).toThrow('invalid percent-encoding');
		expect(() => createBunSqlPool({ url: 'postgres://host/app%E0' })).toThrow(
			'invalid percent-encoding',
		);
	});
});

describe('shared native pool settings', () => {
	const url = 'postgres://pool_user:pool_password@127.0.0.1:1/pool_test';

	const createPrivate = (settings: {
		max?: number;
		idleTimeout?: number;
		maxLifetime?: number;
		connectionTimeout?: number;
	}) =>
		createDatabaseConnection({
			url,
			poolMax: settings.max ?? 10,
			idleTimeoutSeconds: settings.idleTimeout ?? 30,
			maxLifetimeSeconds: settings.maxLifetime ?? 3600,
			connectionTimeoutSeconds: settings.connectionTimeout ?? 10,
		});

	test.each([
		{ max: 10, idleTimeout: 30, maxLifetime: 3600, connectionTimeout: 10 },
		{ max: 2, idleTimeout: 0, maxLifetime: 0, connectionTimeout: 0 },
		{ max: 3, idleTimeout: 0.5, maxLifetime: 1.5, connectionTimeout: 2.5 },
	])('both constructors preserve pool settings: %j', async (settings) => {
		const core = createBunSqlPool({ url, ...settings });

		const privatePool = createPrivate(settings);

		try {
			for (const [name, expected] of Object.entries(settings)) {
				expect(core.options[name as keyof typeof settings]).toBe(
					name === 'max' ? expected : expected * 1000,
				);
				expect(privatePool.options[name as keyof typeof settings]).toBe(
					name === 'max' ? expected : expected * 1000,
				);
			}
		} finally {
			await Promise.all([core.close(), privatePool.close()]);
		}
	});

	test('omitted settings use the shared defaults', () => {
		expect(resolveNativePostgresOptions({ url })).toMatchObject({
			max: 10,
			idleTimeout: 30,
			maxLifetime: 3600,
			connectionTimeout: 10,
		});
	});

	test.each([0, -1, 1.5, NaN, Infinity, 2_147_483_649])(
		'rejects invalid max %s in both paths',
		(max) => {
			expect(() => createBunSqlPool({ url, max })).toThrow(RangeError);
			expect(() => createPrivate({ max })).toThrow(RangeError);
		},
	);

	for (const name of ['idleTimeout', 'maxLifetime', 'connectionTimeout'] as const) {
		test.each([-1, NaN, Infinity, 2_147_483_649])(
			`rejects invalid ${name} %s in both paths`,
			(value) => {
				expect(() => createBunSqlPool({ url, [name]: value })).toThrow(RangeError);
				expect(() => createPrivate({ [name]: value })).toThrow(RangeError);
			},
		);
	}
});

describe('explicit PostgreSQL credentials', () => {
	test('leaves malformed URLs to Bun and preserves a database without a URL login', () => {
		const url = 'postgresql://localhost/app_test';

		expect(postgresUrlOptions('postgres://[')).toEqual({ url: 'postgres://[' });
		expect(postgresUrlOptions(url)).toEqual({ url, database: 'app_test' });
	});

	test('pins decoded login and password rather than ambient credentials', () => {
		process.env.PGUSER = 'ambient_user';
		process.env.PGPASSWORD = 'ambient_password';
		expect(postgresUrlOptions('postgres://fixture%5Fuser:p%40ss@localhost/app_test')).toEqual({
			url: 'postgres://fixture%5Fuser:p%40ss@localhost/app_test',
			database: 'app_test',
			username: 'fixture_user',
			password: 'p@ss',
		});
	});

	test.each([
		'postgres://fixture_user@localhost/app_test',
		'postgres://fixture_user:@localhost/app_test',
	])('an explicit local login without a password cannot inherit PGPASSWORD: %s', (url) => {
		process.env.PGPASSWORD = 'ambient_password';
		const options = postgresUrlOptions(url);

		expect(options.username).toBe('fixture_user');
		expect(typeof options.password).toBe('function');

		if (typeof options.password !== 'function') {
			throw new Error('Expected an explicit empty password provider.');
		}

		expect(options.password()).toBe('');
	});

	test.each([
		'postgres://user%E0:secret@localhost/app_test',
		'postgres://user:secret%E0@localhost/app_test',
	])('refuses malformed credential encoding: %s', (url) => {
		expect(() => postgresUrlOptions(url)).toThrow('invalid percent-encoding');
	});
});
