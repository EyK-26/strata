import { createNativePostgresPool } from '../../src/core/database/postgresNative';

import { type FixtureDatabaseTarget, fixtureDatabaseTarget } from '../../src/db/fixtureSchemaOwner';
import { freshDatabase } from '../../src/db/migrations/runner';

type Environment = Readonly<Record<string, string | undefined>>;

export type FixtureResetOutcome = 'reset' | 'skipped' | 'unset' | 'unreachable';

/** Whether the checked target answers, connecting with exactly its URL and database name. */
export async function fixtureDatabaseReachable(target: FixtureDatabaseTarget): Promise<boolean> {
	const connection = createNativePostgresPool({
		url: target.url,
		max: 1,
		connectionTimeout: 5,
	});

	try {
		await connection`SELECT 1`;

		return true;
	} catch {
		return false;
	} finally {
		await connection.close().catch(() => undefined);
	}
}

/**
 * Migrate and seed the fixture database. Nothing connects when the caller set
 * `SKIP_FIXTURE_TEST_BOOTSTRAP=1` or named no database. The target is checked (production,
 * database name) first, and the probe and the reset both use that checked target.
 */
export async function resetFixtureDatabase(
	reachable: (target: FixtureDatabaseTarget) => Promise<boolean> = fixtureDatabaseReachable,
	env: Environment = process.env,
): Promise<FixtureResetOutcome> {
	if (env.SKIP_FIXTURE_TEST_BOOTSTRAP === '1') {
		return 'skipped';
	}

	if (!env.DATABASE_URL?.trim()) {
		return 'unset';
	}

	const target = fixtureDatabaseTarget({ env });

	if (!(await reachable(target))) {
		return 'unreachable';
	}

	await freshDatabase({ seed: true, databaseUrl: target.url, env });

	return 'reset';
}
