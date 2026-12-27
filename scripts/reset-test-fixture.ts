#!/usr/bin/env bun
/** Reset the fixture database once before an isolated test run; see resetFixtureDatabase for when it does not. */
import { resetFixtureDatabase } from '../tests/helpers/resetFixtureDatabase';

const messages = {
	reset: 'Fixture database reset.',
	skipped: 'Fixture database reset skipped (SKIP_FIXTURE_TEST_BOOTSTRAP=1).',
	unset: 'DATABASE_URL is not set: the fixture database was not reset.',
	unreachable: 'Fixture database unreachable: it was not reset.',
} as const;

const outcome = await resetFixtureDatabase();

console.log(messages[outcome]);

// The tests behind this script would skip or fail without the database, so the run stops here.
if (outcome === 'unset' || outcome === 'unreachable') {
	process.exit(1);
}
