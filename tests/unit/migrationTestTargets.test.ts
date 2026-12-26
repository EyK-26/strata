import { expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { composeMigrationCommands } from '#bootstrap/migrationCommands';

const testUrl = 'postgres://app@127.0.0.1:1/shop_test';

/** What `--test` hands the application: every connection points at the test database. */
const environment = {
	APP_ENV: 'test',
	NODE_ENV: 'test',
	DATABASE_URL: testUrl,
	APP_DATABASE_URL: testUrl,
	TEST_DATABASE_URL: testUrl,
	TEST_MIGRATION_DATABASE_URL: 'postgres://owner@127.0.0.1:1/shop_test',
	MIGRATION_DATABASE_URL: 'postgres://owner@127.0.0.1:1/shop_test',
};

async function refusals(resolved: string, message: string) {
	const directory = await mkdtemp(join(tmpdir(), 'strata-test-targets-'));

	try {
		const commands = composeMigrationCommands({
			directory,
			tenancy: 'none',
			database: () => ({ url: resolved }),
		}).commands;

		for (const run of [
			() => commands.migrate(environment),
			() => commands.fresh(environment),
			() => commands.rollback(environment),
			() => commands.status(environment),
		]) {
			await expect(run()).rejects.toThrow(message);
		}
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
}

test('no schema command runs when the resolver ignores TEST_DATABASE_URL', async () => {
	await refusals(
		'postgres://app@127.0.0.1:1/shop_dev',
		'The application database resolver must use TEST_DATABASE_URL during tests.',
	);
});
