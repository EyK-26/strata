import { describe, expect, test } from 'bun:test';

import { resolveDatabaseOptions } from '#bootstrap/databaseCommands';

// PostgreSQL is the only engine. A URL for another one (here SQLite) fails where the settings
// are read, never as a later connection failure.

describe('configuration for another engine is refused', () => {
	test('a SQLite URL in the application database options', () => {
		for (const [environment, source, reason] of [
			[{ DATABASE_URL: 'sqlite://./app.sqlite' }, 'DATABASE_URL', 'starts with "sqlite:"'],
			[{ APP_DATABASE_URL: 'sqlite::memory:' }, 'APP_DATABASE_URL', 'is not a database URL'],
		] as const) {
			expect(() => resolveDatabaseOptions(environment)).toThrow(
				`${source} ${reason}. Expected a postgres:// or postgresql:// URL.`,
			);
		}
	});
});
