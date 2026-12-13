import type { StarterFeaturePlan } from './featurePlan';

/** A real application boot, with explicit test infrastructure and no automatic schema effects. */
export function renderHttpTest(plan: StarterFeaturePlan): string {
	const loginPath =
		plan.decisions.jwt && !plan.decisions.cookie && !plan.decisions.token
			? '/api/auth/token'
			: '/api/v1/auth/login';

	return [
		'import { expect, test } from "bun:test";',
		'import { createTestApp } from "@getstrata/bootstrap/testing";',
		'import { createApp } from "../src/bootstrap/createApp.ts";',
		'',
		'const databaseUrl = process.env.TEST_DATABASE_URL?.trim();',
		...(plan.decisions.rls
			? ['', 'const operationsUrl = process.env.TEST_OPERATIONS_DATABASE_URL?.trim();']
			: []),
		'',
		'// Point these variables at a dedicated, already migrated test database.',
		'test.skipIf(!databaseUrl' +
			(plan.decisions.rls ? ' || !operationsUrl' : '') +
			')("application HTTP composition", async () => {',
		'  const app = await createTestApp({',
		'    origin: "http://test.local",',
		'    environment: {',
		'      ...process.env,',
		'      APP_ENV: "test", APP_URL: "http://test.local", AUTH_DEV_HEADERS: "false",',
		'      DATABASE_URL: databaseUrl, APP_DATABASE_URL: databaseUrl,',
		...(plan.decisions.rls ? ['      OPERATIONS_DATABASE_URL: operationsUrl,'] : []),
		'      CACHE_DRIVER: "memory", QUEUE_DRIVER: "sync", MAIL_DRIVER: "log", REDIS_URL: "",',
		'    },',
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
		...(plan.decisions.users
			? [
					'    const browser = app.client();',
					'',
					'    await browser.withCsrf();',
					'    const invalid = await browser.postJson(' + JSON.stringify(loginPath) + ', {});',
					'',
					'    expect(invalid.status).toBe(422);',
					'    await invalid.text();',
				]
			: []),
		'  } finally {',
		'    await app.stop();',
		'  }',
		'});',
		'',
	].join('\n');
}
