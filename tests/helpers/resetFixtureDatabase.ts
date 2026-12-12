import { freshDatabase } from '../../src/db/migrations/runner';

import { assertSafeTestDatabaseReset } from './assertSafeTestDatabaseReset';

/** Migrate and seed the fixture database when `reachable` says so; report whether it ran. */
export async function resetFixtureDatabase(reachable: () => Promise<boolean>): Promise<boolean> {
	if (!(await reachable())) {
		return false;
	}

	const target = { ...process.env };

	assertSafeTestDatabaseReset(target);
	await freshDatabase({ seed: true, databaseUrl: target.DATABASE_URL });

	return true;
}
