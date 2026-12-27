// Registers the shared connection's close for the whole run. The connection itself opens, and
// checks its target, only when a test asks for it, so tests that need no database run anywhere.
import './helpers/fixtureDatabase';
import { resetFixtureDatabase } from './helpers/resetFixtureDatabase';

// `--isolate` reruns preloads for every file, and the workers of a parallel run share the fixture
// database. Runners prepare it once before launching tests and set SKIP_FIXTURE_TEST_BOOTSTRAP=1,
// which the reset honours.
await resetFixtureDatabase();
