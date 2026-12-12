#!/usr/bin/env bun
/** Reset the fixture database once before an isolated test run; see resetFixtureDatabase for when it does not. */
import { resetFixtureDatabase } from '../tests/helpers/resetFixtureDatabase';

const messages = {
	reset: 'Fixture database reset.',
	skipped: 'Fixture database reset skipped (SKIP_FIXTURE_TEST_BOOTSTRAP=1).',
	unset: 'DATABASE_URL is not set: the fixture database was not reset.',
	unreachable:
		'Fixture database unreachable: it was not reset, and tests that need it will fail until it is up.',
} as const;

console.log(messages[await resetFixtureDatabase()]);
