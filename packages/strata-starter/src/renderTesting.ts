import type { StarterFeaturePlan } from './featurePlan';

/** A real application boot, with explicit test infrastructure and no automatic schema effects. */
export function renderHttpTest(plan: StarterFeaturePlan): string {
	return [
		'import { expect, test } from "bun:test";',
		'import { createTestApp, testEnvironment } from "@getstrata/bootstrap/testing";',
		'import { createApp } from "../src/bootstrap/createApp.ts";',
		'',
		`// Set TEST_DATABASE_URL${plan.decisions.rls ? ' and TEST_OPERATIONS_DATABASE_URL' : ''} for a dedicated, migrated test database.`,
		`const environment = testEnvironment(process.env, { rls: ${plan.decisions.rls} });`,
		'',
		'test.skipIf(!environment)("application HTTP composition", async () => {',
		'  const app = await createTestApp({',
		'    environment: environment!,',
		'    start: environment => createApp({ environment, migrate: false }),',
		'  });',
		'',
		'  try {',
		'    const response = await app.get("/ready");',
		'',
		'    expect(response.status).toBe(200);',
		'    expect(await response.json()).toMatchObject({ status: "ready" });',
		...(plan.decisions.serverViews
			? [
					'    const page = await app.get("/");',
					'',
					'    expect(page.status).toBe(200);',
					'    expect(page.headers.get("content-type")).toContain("text/html");',
					'    expect(await page.text()).toContain("<html");',
				]
			: []),
		'    const browser = app.client();',
		'',
		'    await browser.withCsrf();',
		'    const invalid = await browser.postJson("/api/v1/auth/login", {});',
		'',
		'    expect(invalid.status).toBe(422);',
		'    await invalid.text();',
		'  } finally {',
		'    await app.stop();',
		'  }',
		'});',
		'',
	].join('\n');
}
