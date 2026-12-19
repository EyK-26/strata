import { describe, expect, test } from 'bun:test';

import { createMigrationCommands } from '../../../src/bootstrap/migrationCommands.ts';
import type { DatabaseConnectionOptions } from '../../../src/core/database/session.ts';

type Environment = Readonly<Record<string, string | undefined>>;

interface EnsureCall {
	readonly provision: boolean;
	readonly environment?: Environment;
}

/** Stops every command at the provisioning step, before any connection opens. */
class Stopped extends Error {}

const defaults: Environment = Object.freeze({
	DATABASE_URL: 'postgres://app:app-secret@localhost/default_app',
	MIGRATION_DATABASE_URL: 'postgres://admin:admin-secret@localhost/default_app',
	OPERATIONS_DATABASE_URL: 'postgres://operations:operations-secret@localhost/default_app',
	APP_KEY: 'never-copied',
});

function commands(
	options: { migrate?: (environment?: Environment) => Promise<void> | Promise<number> } = {},
) {
	const calls: EnsureCall[] = [];

	const databases: Environment[] = [];

	const migrations = createMigrationCommands({
		directory: '/nonexistent/migrations',
		tenancy: 'rls',
		defaults,
		database: (environment): DatabaseConnectionOptions => {
			databases.push(environment);

			return { url: environment.DATABASE_URL ?? '' };
		},
		ensureDatabase: async (call) => {
			calls.push(call);
			throw new Stopped('stopped before connecting');
		},
		...options,
	});

	return { calls, databases, migrations };
}

describe('rollback confirmation', () => {
	// Each class the generated rollback.ts refused before the command moved into the framework.
	for (const environment of [
		{ APP_ENV: 'production' },
		{ APP_ENV: 'staging' },
		{ APP_ENV: 'prod' },
		{ NODE_ENV: 'production', APP_ENV: 'local' },
		{},
	]) {
		test(`refuses ${JSON.stringify(environment)} without --force before provisioning`, async () => {
			const { calls, migrations } = commands();

			const expected = environment.APP_ENV ?? 'production';

			await expect(migrations.rollback(environment)).rejects.toThrow(
				`Rollback changes the database schema in the ${expected} environment; pass --force to confirm.`,
			);
			await expect(migrations.rollback(environment, { force: false })).rejects.toThrow(
				'pass --force to confirm',
			);
			expect(calls).toEqual([]);
		});
	}

	test('decides from the environment passed, not from the process', async () => {
		const { calls, migrations } = commands();

		const previous = process.env.APP_ENV;

		process.env.APP_ENV = 'local';
		try {
			await expect(migrations.rollback({ APP_ENV: 'production' })).rejects.toThrow('--force');
		} finally {
			if (previous === undefined) {
				delete process.env.APP_ENV;
			} else {
				process.env.APP_ENV = previous;
			}
		}
		expect(calls).toEqual([]);
	});

	test('runs with --force in production and without it in development environments', async () => {
		for (const [environment, force] of [
			[{ APP_ENV: 'production', DATABASE_URL: 'postgres://runtime@db/app' }, true],
			[{ APP_ENV: 'local' }, undefined],
			[{ APP_ENV: 'test' }, undefined],
			[{ APP_ENV: 'development' }, false],
		] as const) {
			const { calls, migrations } = commands();

			await expect(migrations.rollback(environment, { force })).rejects.toBeInstanceOf(Stopped);
			expect(calls.map((call) => call.provision)).toEqual([false]);
		}
	});
});

describe('migrate:fresh confirmation', () => {
	for (const environment of [{ APP_ENV: 'production' }, { APP_ENV: 'staging' }, {}]) {
		test(`refuses ${JSON.stringify(environment)} before provisioning`, async () => {
			const { calls, migrations } = commands();

			await expect(migrations.fresh(environment)).rejects.toThrow(
				'migrate:fresh is only available in development/test environments.',
			);
			expect(calls).toEqual([]);
		});
	}

	test('provisions the database in development', async () => {
		const { calls, migrations } = commands();

		await expect(migrations.fresh({ APP_ENV: 'local' })).rejects.toBeInstanceOf(Stopped);
		expect(calls.map((call) => call.provision)).toEqual([true]);
	});
});

describe('provisioning', () => {
	test('test migrations reject an ignored selection before provisioning or applying custom steps', async () => {
		const selected = 'postgres://runtime@db/test';

		const { calls, migrations } = commands({
			migrate: async () => {
				throw new Error('Rejected test configurations cannot apply migrations.');
			},
		});

		await expect(
			migrations.migrate({
				APP_ENV: 'test',
				APP_DATABASE_URL: selected,
				TEST_DATABASE_URL: selected,
				DATABASE_URL: 'postgres://runtime@db/live',
			}),
		).rejects.toThrow('database resolver must use TEST_DATABASE_URL');
		expect(calls).toEqual([]);
	});

	test('migrate provisions; status and withDatabase only use the existing database', async () => {
		const { calls, migrations } = commands();

		const environment = { APP_ENV: 'production', DATABASE_URL: 'postgres://runtime@db/app' };

		await expect(migrations.migrate(environment)).rejects.toBeInstanceOf(Stopped);
		await expect(migrations.status(environment)).rejects.toBeInstanceOf(Stopped);
		await expect(migrations.withDatabase(environment, async () => 1)).rejects.toBeInstanceOf(
			Stopped,
		);
		expect(calls.map((call) => call.provision)).toEqual([true, false, false]);
	});

	test('without ensureDatabase the command connects to the resolved database', async () => {
		const failure = new Error('connection options read');

		const migrations = createMigrationCommands({
			directory: '/nonexistent/migrations',
			tenancy: 'none',
			defaults: {},
			database: () => {
				throw failure;
			},
		});

		await expect(migrations.status({ APP_ENV: 'local' })).rejects.toBe(failure);
	});
});

describe('environment resolution', () => {
	test('outside production a missing runtime URL takes only the database defaults', async () => {
		const { calls, migrations } = commands();

		await expect(
			migrations.migrate({ APP_ENV: 'local', MIGRATION_DATABASE_URL: ' ' }),
		).rejects.toBeInstanceOf(Stopped);
		expect(calls[0]?.environment).toEqual({
			APP_ENV: 'local',
			DATABASE_URL: defaults.DATABASE_URL,
			MIGRATION_DATABASE_URL: defaults.MIGRATION_DATABASE_URL,
			OPERATIONS_DATABASE_URL: defaults.OPERATIONS_DATABASE_URL,
			TENANCY_DRIVER: 'rls',
		});
		expect(Object.isFrozen(calls[0]?.environment)).toBe(true);
	});

	test('a supplied URL, or production, keeps the defaults out', async () => {
		for (const environment of [
			{ APP_ENV: 'local', DATABASE_URL: 'postgres://runtime@db/chosen' },
			{ APP_ENV: 'local', APP_DATABASE_URL: 'postgres://runtime@db/chosen' },
			{ APP_ENV: 'production' },
		]) {
			const { calls, migrations } = commands();

			await expect(migrations.migrate(environment)).rejects.toBeInstanceOf(Stopped);
			expect(calls[0]?.environment).toEqual({ ...environment, TENANCY_DRIVER: 'rls' });
		}
	});

	test('the tenancy driver comes from the application, not from the environment', async () => {
		const { calls, migrations } = commands();

		await expect(
			migrations.status({ APP_ENV: 'production', TENANCY_DRIVER: 'none' }),
		).rejects.toBeInstanceOf(Stopped);
		expect(calls[0]?.environment?.TENANCY_DRIVER).toBe('rls');
	});
});

describe('custom apply step', () => {
	test('receives the resolved environment and reports a count only when it returns one', async () => {
		const received: (Environment | undefined)[] = [];

		const counted = commands({
			migrate: async (environment) => {
				received.push(environment);

				return 3;
			},
		});

		expect(await counted.migrations.migrate({ APP_ENV: 'local' })).toBe(3);
		expect(received[0]?.DATABASE_URL).toBe(defaults.DATABASE_URL);
		expect(received[0]?.TENANCY_DRIVER).toBe('rls');
		expect(counted.calls).toEqual([]);

		const silent = commands({
			migrate: async () => {},
		});

		expect(await silent.migrations.migrate({ APP_ENV: 'local' })).toBeUndefined();
	});
});
