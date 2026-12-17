import { afterEach, describe, expect, test } from 'bun:test';

import { resolveDatabaseOptions } from '@getstrata/bootstrap/databaseCommands';
import { createDatabaseBindings } from '@getstrata/core/database/bindings';
import { PersistenceError } from '@getstrata/core/database/errors';
import { resolveDatabaseDriver } from '@getstrata/core/database/schema/driver';
import { dialectFor } from '@getstrata/core/database/sqlDialects';

import { bootQueueApplication } from '../../src/cli/commands/queueApplication';

// SQLite was removed in 7.0. Configuration left over from an earlier release must fail at
// the first boundary that reads it, with a message that names PostgreSQL, never fall through
// to a generic error or a later connection failure.

describe('SQLite configuration is refused', () => {
	test('a sqlite connection in the database bindings', () => {
		let failure: unknown;

		try {
			createDatabaseBindings({
				default: 'main',
				connections: { main: { driver: 'sqlite', filename: ':memory:' } as never },
			});
		} catch (error) {
			failure = error;
		}

		expect(failure).toBeInstanceOf(PersistenceError);
		expect((failure as PersistenceError).code).toBe('DATABASE_CONFIG_INVALID');
		expect(((failure as PersistenceError).cause as Error).message).toBe(
			'SQLite is no longer supported; Strata requires PostgreSQL.',
		);
	});

	test('DB_CONNECTION=sqlite and a sqlite: URL in driver resolution', () => {
		expect(() => resolveDatabaseDriver({ connection: 'SQLite' })).toThrow(
			'Unsupported DB_CONNECTION: SQLite. SQLite is no longer supported; Strata requires PostgreSQL.',
		);
		expect(() => resolveDatabaseDriver({ url: 'sqlite://./app.sqlite' })).toThrow(
			'Unsupported database URL scheme sqlite:. SQLite is no longer supported; Strata requires PostgreSQL.',
		);
		expect(resolveDatabaseDriver({ url: 'postgresql://localhost/app' })).toBe('pgsql');
	});

	test('the sqlite SQL dialect', () => {
		expect(() => dialectFor('sqlite' as never)).toThrow(
			'Unsupported SQL driver "sqlite"; Strata supports PostgreSQL (pgsql) only.',
		);
	});

	test('a sqlite driver or sqlite: URL in the application database options', () => {
		expect(() => resolveDatabaseOptions({}, { driver: 'sqlite' as never })).toThrow(
			'Unsupported database driver "sqlite". SQLite is no longer supported; Strata requires PostgreSQL.',
		);

		for (const [environment, source] of [
			[{ DATABASE_URL: 'sqlite://./app.sqlite' }, 'DATABASE_URL'],
			[{ APP_DATABASE_URL: 'sqlite::memory:' }, 'APP_DATABASE_URL'],
			[{ APP_ENV: 'local' }, "the application's default database URL"],
		] as const) {
			expect(() =>
				resolveDatabaseOptions(environment, { driver: 'pgsql', defaultUrl: 'sqlite:app.db' }),
			).toThrow(
				`${source} is a sqlite: URL. SQLite is no longer supported; Strata requires PostgreSQL: expected a postgres:// or postgresql:// URL.`,
			);
		}
	});
});

describe('queue commands refuse SQLite', () => {
	const keys = ['APP_ENV', 'DATABASE_URL', 'DB_CONNECTION', 'FEATURE_MFA'] as const;

	const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));

	afterEach(() => {
		for (const key of keys) {
			if (previous[key] === undefined) {
				delete process.env[key];
			} else {
				process.env[key] = previous[key];
			}
		}
	});

	test.each([
		['a sqlite: DATABASE_URL', { DATABASE_URL: 'sqlite://./queue.sqlite' }],
		[
			'DB_CONNECTION=sqlite',
			{ DATABASE_URL: 'postgresql://localhost/app', DB_CONNECTION: 'sqlite' },
		],
	])('%s', async (_name, environment: Record<string, string>) => {
		process.env.APP_ENV = 'local';
		process.env.FEATURE_MFA = 'false';
		delete process.env.DB_CONNECTION;
		Object.assign(process.env, environment);

		await expect(bootQueueApplication()).rejects.toThrow(
			'Queue commands no longer support SQLite; set DATABASE_URL to a postgres:// or postgresql:// URL.',
		);
	});
});
