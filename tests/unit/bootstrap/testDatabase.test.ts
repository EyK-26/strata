import { expect, test } from 'bun:test';

import {
	assertResolvedTestDatabase,
	assertTestDatabaseTargets,
} from '../../../src/bootstrap/testDatabase';

const application = {
	DATABASE_URL: 'postgres://app@pooler/shop',
	MIGRATION_DATABASE_URL: 'postgres://owner@direct/postgres',
};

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
			application,
			'postgres://test@direct/postgres',
			'postgres://owner@direct/postgres',
		),
	).toThrow('separate from MIGRATION_DATABASE_URL');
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

	expect(() =>
		assertResolvedTestDatabase(runtime, runtime, application, environment),
	).not.toThrow();
	expect(() =>
		assertResolvedTestDatabase(runtime, runtime, application, {
			...environment,
			MIGRATION_DATABASE_URL: 'postgres://other@direct/postgres',
		}),
	).toThrow('TEST_MIGRATION_DATABASE_URL');
});
