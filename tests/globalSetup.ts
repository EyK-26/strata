import { fixtureDatabase } from './helpers/fixtureDatabase';
import { resetFixtureDatabase } from './helpers/resetFixtureDatabase';

if (process.env.DATABASE_URL) {
	fixtureDatabase.connection();
}

// `--isolate` reruns preloads for every file: isolated runners reset once beforehand
// (scripts/reset-test-fixture.ts) and set SKIP_FIXTURE_TEST_BOOTSTRAP=1.
if (process.env.SKIP_FIXTURE_TEST_BOOTSTRAP !== '1') {
	await resetFixtureDatabase(() => fixtureDatabase.ping());
}
