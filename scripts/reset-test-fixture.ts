#!/usr/bin/env bun
/** Reset the fixture database once before an isolated test run; a no-op when it is unreachable. */
import { databaseConfig } from '../src/config/database';
import { createDatabaseConnection } from '../src/db/connection/createConnection';
import { resetFixtureDatabase } from '../tests/helpers/resetFixtureDatabase';

async function reachable(): Promise<boolean> {
	if (!process.env.DATABASE_URL) {
		return false;
	}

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

const reset = await resetFixtureDatabase(reachable);

console.log(
	reset ? 'Fixture database reset.' : 'Fixture database unreachable; tests that need it skip.',
);
