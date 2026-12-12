/** Run by fixtureEntrypoints.test.ts as a test file that never asks for the fixture database. */
import { expect, test } from 'bun:test';

test('needs no database', () => {
	expect(1 + 1).toBe(2);
});
