import { test } from 'bun:test';
import { existsSync } from 'node:fs';

const IN_CI = process.env.CI === 'true';

const reported = new Set<string>();

/**
 * `test` when the infrastructure a test needs is present. Locally a missing service skips
 * the test and names what is missing, so failures in a partial environment mean something.
 * CI always runs it: there a missing service is a broken pipeline and must fail loudly.
 */
function testWithInfrastructure(available: boolean, missing: string): typeof test {
	if (available || IN_CI) {
		return test;
	}

	if (!reported.has(missing)) {
		reported.add(missing);
		console.warn(`[skip] ${missing}. These tests still run in CI.`);
	}

	return test.skip;
}

/** Disposable local Postgres administrator connection for provisioning and RLS acceptance. */
const postgresAdminTest = testWithInfrastructure(
	Boolean(process.env.MIGRATION_DATABASE_URL),
	'MIGRATION_DATABASE_URL (disposable Postgres administrator) is not set',
);

/** A Chromium the installed Playwright can launch. */
async function chromiumAvailable(): Promise<boolean> {
	if (process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH) {
		return existsSync(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH);
	}

	try {
		const { chromium } = await import('playwright');

		return existsSync(chromium.executablePath());
	} catch {
		return false;
	}
}

export { chromiumAvailable, postgresAdminTest, testWithInfrastructure };
