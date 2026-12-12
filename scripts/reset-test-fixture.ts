#!/usr/bin/env bun
/** Reset the fixture database once before an isolated test run; see resetFixtureDatabase for when it does not. */
import { databaseConfig } from '../src/config/database';
import { createDatabaseConnection } from '../src/db/connection/createConnection';
import { resetFixtureDatabase } from '../tests/helpers/resetFixtureDatabase';

async function reachable(): Promise<boolean> {
	const connection = createDatabaseConnection(databaseConfig);

	try {
		await connection`SELECT 1`;

		return true;
	} catch {
		return false;
	} finally {
		await connection.close().catch(() => undefined);
	}
}

const messages = {
	reset: 'Fixture database reset.',
	skipped: 'Fixture database reset skipped (SKIP_FIXTURE_TEST_BOOTSTRAP=1).',
	unset: 'DATABASE_URL is not set; tests that need the fixture database skip.',
	unreachable: 'Fixture database unreachable; tests that need it skip.',
} as const;

console.log(messages[await resetFixtureDatabase(reachable)]);
