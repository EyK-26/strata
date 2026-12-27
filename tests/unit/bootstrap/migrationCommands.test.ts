import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';

import { composeMigrationCommands } from '#bootstrap/migrationCommands';

import * as databaseCommands from '../../../src/bootstrap/databaseCommands.ts';
import { testEnvironment } from '../../../src/bootstrap/testDatabase';

type Environment = Readonly<Record<string, string | undefined>>;

/** Stops every command where it would reach PostgreSQL. */
class Stopped extends Error {}

const spies = () => ({
	provision: spyOn(databaseCommands, 'ensureDatabase').mockResolvedValue(),
	connect: spyOn(databaseCommands, 'withMigrationDatabase').mockRejectedValue(new Stopped()),
	inspect: spyOn(databaseCommands, 'withMigrationStatusDatabase').mockRejectedValue(new Stopped()),
});

let database: ReturnType<typeof spies>;

beforeEach(() => {
	database = spies();
});

afterEach(() => {
	for (const spy of Object.values(database)) {
		spy.mockRestore();
	}
});

/** Neither provisioning nor a connection was attempted. */
function expectUntouched(): void {
	for (const spy of Object.values(database)) {
		expect(spy).not.toHaveBeenCalled();
	}
}

const commands = (tenancy: 'none' | 'rls' = 'rls') =>
	composeMigrationCommands({ directory: '/nonexistent/migrations', tenancy }).commands;

const LOCAL = { APP_ENV: 'local', DATABASE_URL: 'postgres://runtime@db/app' };

const PRODUCTION = { APP_ENV: 'production', DATABASE_URL: 'postgres://runtime@db/app' };

const OPERATIONS = ['migrate', 'rollback', 'status', 'fresh', 'withDatabase'] as const;

/** Run one command, counting whether its own work started. */
function run(
	operation: (typeof OPERATIONS)[number],
	environment: Environment,
	tenancy: 'none' | 'rls',
	started: () => void = () => {},
) {
	return operation === 'withDatabase'
		? commands(tenancy).withDatabase(environment, async () => started())
		: commands(tenancy)[operation](environment);
}

describe('rollback confirmation', () => {
	for (const environment of [
		{ APP_ENV: 'production' },
		{ APP_ENV: 'staging' },
		{ APP_ENV: 'prod' },
		{ NODE_ENV: 'production', APP_ENV: 'local' },
		{},
	]) {
		test(`refuses ${JSON.stringify(environment)} without --force before connecting`, async () => {
			const expected = environment.APP_ENV ?? 'production';

			await expect(commands().rollback(environment)).rejects.toThrow(
				`Rollback changes the database schema in the ${expected} environment; pass --force to confirm.`,
			);
			await expect(commands().rollback(environment, { force: false })).rejects.toThrow(
				'pass --force to confirm',
			);
			expectUntouched();
		});
	}

	test('decides from the environment passed, not from the process', async () => {
		const previous = process.env.APP_ENV;

		process.env.APP_ENV = 'local';
		try {
			await expect(commands().rollback({ APP_ENV: 'production' })).rejects.toThrow('--force');
		} finally {
			if (previous === undefined) {
				delete process.env.APP_ENV;
			} else {
				process.env.APP_ENV = previous;
			}
		}
		expectUntouched();
	});

	test('runs with --force in production and without it in development environments', async () => {
		for (const [environment, force] of [
			[PRODUCTION, true],
			[LOCAL, undefined],
			[{ ...LOCAL, APP_ENV: 'test' }, undefined],
			[{ ...LOCAL, APP_ENV: 'development' }, false],
		] as const) {
			await expect(commands().rollback(environment, { force })).rejects.toBeInstanceOf(Stopped);
		}

		expect(database.connect).toHaveBeenCalledTimes(4);
		expect(database.provision).not.toHaveBeenCalled();
	});
});

describe('migrate:fresh confirmation', () => {
	for (const environment of [{ APP_ENV: 'production' }, { APP_ENV: 'staging' }, {}]) {
		test(`refuses ${JSON.stringify(environment)} before connecting`, async () => {
			await expect(commands().fresh(environment)).rejects.toThrow(
				'migrate:fresh is only available in development/test environments.',
			);
			expectUntouched();
		});
	}

	test('provisions the database in development', async () => {
		await expect(commands().fresh(LOCAL)).rejects.toBeInstanceOf(Stopped);
		expect(database.provision).toHaveBeenCalledTimes(1);
	});
});

describe('environment resolution', () => {
	test('production migration, status and withDatabase use an existing database', async () => {
		await expect(commands().migrate(PRODUCTION)).rejects.toBeInstanceOf(Stopped);
		await expect(commands().status(PRODUCTION)).rejects.toBeInstanceOf(Stopped);
		await expect(commands().withDatabase(PRODUCTION, async () => 1)).rejects.toBeInstanceOf(
			Stopped,
		);
		expect(database.provision).not.toHaveBeenCalled();
	});

	test('a blank variable is an unset one', async () => {
		await expect(
			commands().migrate({ ...LOCAL, MIGRATION_DATABASE_URL: ' ' }),
		).rejects.toBeInstanceOf(Stopped);

		const environment = database.connect.mock.calls[0]?.[2]?.environment;

		expect(environment).toEqual({ ...LOCAL, TENANCY_DRIVER: 'rls' });
		expect(Object.isFrozen(environment)).toBe(true);
	});

	test('the tenancy driver comes from the application, not from the environment', async () => {
		await expect(
			commands().status({ ...PRODUCTION, TENANCY_DRIVER: 'none' }),
		).rejects.toBeInstanceOf(Stopped);
		expect(database.inspect.mock.calls[0]?.[1].TENANCY_DRIVER).toBe('rls');
	});
});

describe('test runs', () => {
	const runtime = 'postgres://test_runtime@direct/test_database';

	const migration = 'postgres://owner@direct/test_database';

	const selected: Environment = {
		APP_ENV: 'test',
		DATABASE_URL: runtime,
		APP_DATABASE_URL: runtime,
		TEST_DATABASE_URL: runtime,
		MIGRATION_DATABASE_URL: migration,
		TEST_MIGRATION_DATABASE_URL: migration,
	};

	test.each(
		OPERATIONS.flatMap((operation) =>
			(
				[
					[
						'another migration server',
						{ MIGRATION_DATABASE_URL: 'postgres://owner@production/postgres' },
						'none',
						'Test migrations must use TEST_MIGRATION_DATABASE_URL',
					],
					[
						'another migration login',
						{ MIGRATION_DATABASE_URL: 'postgres://other@direct/postgres' },
						'none',
						'Test migrations must use TEST_MIGRATION_DATABASE_URL',
					],
					['no operations login', {}, 'rls', 'explicit OPERATIONS_DATABASE_URL'],
				] as const
			).map(([name, settings, tenancy, message]) => ({
				operation,
				name,
				settings,
				tenancy,
				message,
			})),
		),
	)(
		'$operation refuses $name before connecting or running its work',
		async ({ operation, settings, tenancy, message }) => {
			let started = 0;

			await expect(
				run(operation, { ...selected, ...settings }, tenancy, () => started++),
			).rejects.toThrow(message);
			expect(started).toBe(0);
			expectUntouched();
		},
	);

	test.each(['none', 'rls'] as const)(
		'a selected test database is the only one a %s command names',
		async (tenancy) => {
			const environment = testEnvironment(
				{
					DATABASE_URL: 'postgres://runtime@db/development',
					TEST_DATABASE_URL: 'postgres://runtime@db/isolated',
					TEST_OPERATIONS_DATABASE_URL: 'postgres://operations@db/isolated',
				},
				{ tenancy: tenancy === 'rls' ? 'rls' : undefined },
			);

			if (!environment) {
				throw new Error('test configuration missing');
			}

			for (const operation of OPERATIONS) {
				await expect(run(operation, environment, tenancy)).rejects.toBeInstanceOf(Stopped);
			}

			const urls = [
				...database.provision.mock.calls.map(([options]) => options.runtimeUrl),
				...database.connect.mock.calls.map(([options]) => options.url),
				...database.inspect.mock.calls.map(([options]) => options.url),
			];

			// migrate and fresh also provision.
			expect(urls).toEqual(
				new Array<string>(OPERATIONS.length + 2).fill('postgres://runtime@db/isolated'),
			);
		},
	);
});

test.each(['production', 'staging'])(
	'%s schema commands validate the runtime login before connecting',
	async (APP_ENV) => {
		const environment = { APP_ENV, DATABASE_URL: 'postgres://postgres@db/shop' };

		let started = 0;

		await expect(commands().migrate(environment)).rejects.toThrow('NOBYPASSRLS');
		await expect(commands().status(environment)).rejects.toThrow('NOBYPASSRLS');
		await expect(commands().rollback(environment, { force: true })).rejects.toThrow('NOBYPASSRLS');
		await expect(
			commands().withDatabase(environment, async () => {
				started++;
			}),
		).rejects.toThrow('NOBYPASSRLS');

		const shared = 'postgres://app@db/shop';

		await expect(
			commands().migrate({ APP_ENV, DATABASE_URL: shared, OPERATIONS_DATABASE_URL: shared }),
		).rejects.toThrow('distinct PostgreSQL login');
		expect(started).toBe(0);
		expectUntouched();
	},
);
