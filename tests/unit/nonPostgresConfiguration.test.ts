import { describe, expect, test } from 'bun:test';

import { resolveDatabaseOptions } from '#bootstrap/databaseCommands';
import { createDatabaseBindings } from '#core/database/bindings';
import { PersistenceError } from '#core/database/errors';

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
