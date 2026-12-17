import { describe, expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

describe('with-host-env.sh', () => {
	test('reads scripts/with-host-env.sh text: APP_DATABASE_URL strata_app@strata_test, fixture DATABASE_URL postgres@strata_fixture_test', async () => {
		const text = await readFile(join(import.meta.dir, '../../scripts/with-host-env.sh'), 'utf8');

		expect(text).toContain('postgresql://strata_app:');
		expect(text).toContain('@localhost:54329/strata_test');
		expect(text).toContain('@localhost:54329/strata_fixture_test');
		expect(text).toContain('Fixture DATABASE_URL is fixture admin');
		expect(text).toContain('It is not an HTTP runtime credential');
		expect(text).not.toMatch(/Fixture DATABASE_URL is (?:an )?HTTP runtime/i);
	});
});
