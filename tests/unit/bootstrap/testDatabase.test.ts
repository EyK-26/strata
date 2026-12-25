import { expect, test } from 'bun:test';

import {
	assertResolvedTestDatabase,
	assertSeparateTestRedis,
	assertTestDatabaseTargets,
	testEnvironment,
} from '../../../src/bootstrap/testDatabase';

const application = {
	DATABASE_URL: 'postgres://app@pooler/shop',
	MIGRATION_DATABASE_URL: 'postgres://owner@direct/postgres',
};

test('test Redis settings require valid URLs and separate host and port identities', () => {
	for (const malformed of [
		'broken',
		'https://cache.test/1',
		'redis:///1',
		'redis://cache.test/?x=1',
		'redis://cache.test/#1',
	]) {
		expect(() => assertSeparateTestRedis(malformed)).toThrow(
			'TEST_REDIS_URL must be a Redis URL with an explicit host.',
		);
	}

	expect(() => assertSeparateTestRedis('redis://cache.test/1', 'cache.test')).toThrow(
		'REDIS_URL must be a Redis URL with an explicit host.',
	);
	expect(() =>
		assertSeparateTestRedis('rediss://user@LOCALHOST.:6379/5', 'redis://127.0.0.1/0'),
	).toThrow('TEST_REDIS_URL must use a separate Redis server from REDIS_URL.');
	expect(() =>
		assertSeparateTestRedis('redis://localhost:6380/1', 'redis://127.0.0.1/0'),
	).not.toThrow();
});

test('test isolation compares the effective direct administrative database of a pooled application', () => {
	for (const runtime of [
		'postgres://test@direct/shop',
		'postgresql://different@DIRECT.:5432/sh%6Fp',
	]) {
		expect(() =>
			assertTestDatabaseTargets(application, runtime, 'postgres://owner@direct/shop'),
		).toThrow('separate from MIGRATION_DATABASE_URL');
	}

	expect(() =>
		assertTestDatabaseTargets(
			application,
			'postgres://test@direct/shop_test',
			'postgres://owner@direct/shop_test',
		),
	).not.toThrow();
	// Configured administrative databases remain protected alongside effective destinations.
	expect(() =>
		assertTestDatabaseTargets(
			{ ...application, MIGRATION_DATABASE_URL: 'postgres://owner@direct/maintenance' },
			'postgres://test@direct/maintenance',
			'postgres://owner@direct/maintenance',
		),
	).toThrow('separate from MIGRATION_DATABASE_URL');
});

test('test isolation rejects PostgreSQL system databases even without an application conflict', () => {
	for (const database of ['%70ostgres', 'template0', 'template1']) {
		expect(() => assertTestDatabaseTargets({}, `postgres://test@direct/${database}`)).toThrow(
			'A PostgreSQL system database cannot be used as an application database.',
		);
	}
});

test('test runtime, migration and operations roles must target the same database', () => {
	const runtime = 'postgres://test@direct/shop_test';

	const migration = 'postgres://owner@direct/shop_test';

	const operations = 'postgres://operations@direct/shop_test';

	expect(() =>
		assertTestDatabaseTargets(application, runtime, migration, operations),
	).not.toThrow();
	expect(() =>
		assertTestDatabaseTargets(application, runtime, 'postgres://owner@direct/shop', operations),
	).toThrow('TEST_MIGRATION_DATABASE_URL');
	expect(() =>
		assertTestDatabaseTargets(application, runtime, migration, 'postgres://operations@direct/shop'),
	).toThrow('TEST_OPERATIONS_DATABASE_URL');
});

test('effective administrative conflicts normalize local aliases and decode identifiers once', () => {
	for (const host of ['localhost', 'LOCALHOST.', '127.0.0.1', '[::1]', '[::ffff:127.0.0.1]']) {
		expect(() =>
			assertTestDatabaseTargets(
				{ ...application, MIGRATION_DATABASE_URL: `postgres://owner@${host}/postgres` },
				'postgres://test@localhost/shop',
			),
		).toThrow('separate from MIGRATION_DATABASE_URL');
	}

	expect(() =>
		assertTestDatabaseTargets(
			{ ...application, DATABASE_URL: 'postgres://app@pooler/shop%2561' },
			'postgres://test@direct/shop%2561',
		),
	).toThrow('separate from MIGRATION_DATABASE_URL');
	expect(() =>
		assertTestDatabaseTargets(
			{ ...application, DATABASE_URL: 'postgres://app@pooler/shop%2561' },
			'postgres://test@direct/shopa',
		),
	).not.toThrow();
});

test('identity override query parameters cannot redirect a test or effective application migration', () => {
	for (const parameter of [
		'host',
		'hostaddr',
		'port',
		'database',
		'dbname',
		'user',
		'username',
		'service',
		'options',
	]) {
		expect(() =>
			assertTestDatabaseTargets(
				{
					...application,
					MIGRATION_DATABASE_URL: `${application.MIGRATION_DATABASE_URL}?${parameter}=other`,
				},
				'postgres://test@direct/test',
			),
		).toThrow('without connection identity overrides');
		expect(() =>
			assertTestDatabaseTargets(application, `postgres://test@direct/test?${parameter}=other`),
		).toThrow('without connection identity overrides');
	}
});

test('a resolved maintenance path retains the selected test administrative target and login', () => {
	const runtime = 'postgres://test@direct/shop_test';

	const environment = {
		TEST_MIGRATION_DATABASE_URL: 'postgres://owner@direct/shop_test',
		MIGRATION_DATABASE_URL: 'postgres://owner@direct/postgres',
	};

	expect(() => assertResolvedTestDatabase(runtime, runtime, environment)).not.toThrow();
	expect(() =>
		assertResolvedTestDatabase(runtime, runtime, {
			...environment,
			MIGRATION_DATABASE_URL: 'postgres://other@direct/postgres',
		}),
	).toThrow('TEST_MIGRATION_DATABASE_URL');
});

// A boot only sees the rewritten environment, so each of these has to be refused here.
test.each([
	['runtime', { APP_DATABASE_URL: 'postgres://app@db/shop_test' }, 'APP_DATABASE_URL'],
	[
		'migration',
		{ MIGRATION_DATABASE_URL: 'postgres://owner@db/shop_test' },
		'MIGRATION_DATABASE_URL',
	],
	[
		'operations',
		{ OPERATIONS_DATABASE_URL: 'postgres://ops@db/shop_test' },
		'OPERATIONS_DATABASE_URL',
	],
])('testEnvironment refuses a test database that is the %s database', (_class, used, setting) => {
	const input = { TEST_DATABASE_URL: 'postgres://test@db/shop_test' };

	expect(testEnvironment(input, {})?.DATABASE_URL).toBe(input.TEST_DATABASE_URL);
	expect(() => testEnvironment({ ...input, ...used }, {})).toThrow(
		`The test database must be separate from ${setting}.`,
	);
});

test('testEnvironment refuses a test Redis server that is the application one', () => {
	const input = {
		TEST_DATABASE_URL: 'postgres://test@db/shop_test',
		TEST_REDIS_URL: 'redis://cache.test:6379/1',
	};

	const selected = { ...input, CACHE_DRIVER: 'redis' };

	expect(testEnvironment(selected, {})?.REDIS_URL).toBe(input.TEST_REDIS_URL);
	expect(() => testEnvironment({ ...selected, REDIS_URL: 'redis://cache.test/0' }, {})).toThrow(
		'TEST_REDIS_URL must use a separate Redis server from REDIS_URL.',
	);
});

test.each([
	'localhost',
	'localhost.',
	'127.1',
	'2130706433',
	'0x7f.0.0.1',
	'127.0.0.2',
	'0.0.0.0',
	'0',
	'[::]',
	'[::1]',
	'[::ffff:127.1.2.3]',
	'%2Fvar%2Frun%2Fpostgresql',
])('a server written %s is this machine, for PostgreSQL and Redis', (host) => {
	expect(() =>
		assertTestDatabaseTargets(
			{ DATABASE_URL: `postgres://app@${host}/shop` },
			'postgres://test@localhost/shop',
		),
	).toThrow('separate from DATABASE_URL');

	// A socket directory is not a Redis URL host.
	if (!host.startsWith('%')) {
		expect(() => assertSeparateTestRedis(`redis://${host}:6379/1`, 'redis://localhost/0')).toThrow(
			'separate Redis server',
		);
	}
});

test('another machine is not mistaken for this one, and a socket path parameter is refused', () => {
	for (const host of ['128.0.0.1', '10.0.0.1', 'db.internal', '[::2]']) {
		expect(() =>
			assertTestDatabaseTargets(
				{ DATABASE_URL: `postgres://app@${host}/shop` },
				'postgres://test@localhost/shop',
			),
		).not.toThrow();
	}

	expect(() =>
		assertTestDatabaseTargets(
			{},
			'postgres://test@db/shop_test?path=%2Fvar%2Frun%2Fpostgresql%2F.s.PGSQL.5432',
		),
	).toThrow('without connection identity overrides');
});

test('Redis serves only what a driver selects, on a server of its own', () => {
	const input = {
		TEST_DATABASE_URL: 'postgres://runtime@db/disposable',
		TEST_MIGRATION_DATABASE_URL: 'postgres://owner@db/disposable',
		TEST_REDIS_URL: 'redis://127.0.0.1:6380',
	};

	expect(testEnvironment(input, {})).toMatchObject({
		REDIS_URL: '',
		QUEUE_DRIVER: 'sync',
		CACHE_DRIVER: 'array',
	});

	const selected = { ...input, CACHE_DRIVER: 'redis', QUEUE_DRIVER: 'redis' };

	expect(testEnvironment(selected, {})).toMatchObject({
		REDIS_URL: input.TEST_REDIS_URL,
		QUEUE_DRIVER: 'redis',
		CACHE_DRIVER: 'redis',
	});

	// A selected Redis driver never falls back, and never uses the application's server.
	for (const driver of ['CACHE_DRIVER', 'QUEUE_DRIVER']) {
		expect(() =>
			testEnvironment(
				{ ...input, TEST_REDIS_URL: '', [driver]: 'redis', REDIS_URL: 'redis://live:6379' },
				{},
			),
		).toThrow('require a disposable TEST_REDIS_URL');
	}
});
