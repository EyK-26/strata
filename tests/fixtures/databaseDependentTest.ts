/** Run by fixtureEntrypoints.test.ts as a test file that asks for the fixture database. */
import { test } from 'bun:test';

import { fixtureDatabase } from '../helpers/fixtureDatabase';

test('asks for the database', () => {
	fixtureDatabase.connection();
});
