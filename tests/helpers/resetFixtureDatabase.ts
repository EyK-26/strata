import { fixtureDatabaseUrl } from '../../src/db/fixtureSchemaOwner';
import { freshDatabase } from '../../src/db/migrations/runner';

type Environment = Readonly<Record<string, string | undefined>>;

export type FixtureResetOutcome = 'reset' | 'skipped' | 'unset' | 'unreachable';

/**
 * Migrate and seed the fixture database. Nothing connects when the caller set
 * `SKIP_FIXTURE_TEST_BOOTSTRAP=1` or named no database, and the target is checked
 * (production, database name) before `reachable` opens a connection.
 */
export async function resetFixtureDatabase(
	reachable: () => Promise<boolean>,
	env: Environment = process.env,
): Promise<FixtureResetOutcome> {
	if (env.SKIP_FIXTURE_TEST_BOOTSTRAP === '1') {
		return 'skipped';
	}

	if (!env.DATABASE_URL?.trim()) {
		return 'unset';
	}

	const databaseUrl = fixtureDatabaseUrl({ env });

	if (!(await reachable())) {
		return 'unreachable';
	}

	await freshDatabase({ seed: true, databaseUrl, env });

	return 'reset';
}
