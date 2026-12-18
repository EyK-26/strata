import { afterEach, describe, expect, test } from 'bun:test';

import { resolveDatabaseOptions } from '@getstrata/bootstrap/databaseCommands';
import { createDatabaseBindings } from '@getstrata/core/database/bindings';
import { PersistenceError } from '@getstrata/core/database/errors';

import { bootQueueApplication } from '../../src/cli/commands/queueApplication';

// PostgreSQL is the only engine. Configuration for another one (here SQLite) fails at the
// first boundary that reads it with a generic error, never a later connection failure.

describe('configuration for another engine is refused', () => {
	test('a SQLite connection in the database bindings', () => {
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
	});

	test('a SQLite URL in the application database options', () => {
		for (const [environment, source, reason] of [
			[{ DATABASE_URL: 'sqlite://./app.sqlite' }, 'DATABASE_URL', 'starts with "sqlite:"'],
			[{ APP_DATABASE_URL: 'sqlite::memory:' }, 'APP_DATABASE_URL', 'is not a database URL'],
			[{ APP_ENV: 'local' }, "the application's default database URL", 'is not a database URL'],
		] as const) {
			expect(() => resolveDatabaseOptions(environment, { defaultUrl: 'sqlite:app.db' })).toThrow(
				`${source} ${reason}. Expected a postgres:// or postgresql:// URL.`,
			);
		}
	});
});

describe('queue commands refuse a URL for another engine', () => {
	const keys = ['APP_ENV', 'DATABASE_URL', 'FEATURE_MFA'] as const;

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

	test.each([['a SQLite DATABASE_URL', { DATABASE_URL: 'sqlite://./queue.sqlite' }]])(
		'%s',
		async (_name, environment: Record<string, string>) => {
			process.env.APP_ENV = 'local';
			process.env.FEATURE_MFA = 'false';
			Object.assign(process.env, environment);

			await expect(bootQueueApplication()).rejects.toThrow(
				'Queue commands require DATABASE_URL to be a postgres:// or postgresql:// URL.',
			);
		},
	);
});
