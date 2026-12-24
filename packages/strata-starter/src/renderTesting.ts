import type { StarterFeaturePlan } from './featurePlan';

/** A real application boot, with explicit test infrastructure and no automatic schema effects. */
export function renderHttpTest(plan: StarterFeaturePlan): string {
	const { rls, redis, redisQueue, serverViews } = plan.decisions;

	const redisCache = plan.layers.cache === 'redis';

	const redisOptions = redis
		? `, redis: process.env.TEST_REDIS_URL ? { cache: ${redisCache}, queue: ${redisQueue} } : undefined`
		: '';

	return [
		'import { expect, test } from "bun:test";',
		...(redisCache
			? ['import { CORE_CACHE_TOKEN } from "@getstrata/core/contracts/serviceTokens";']
			: []),
		...(redisQueue ? ['import { Job } from "@getstrata/core/queue";'] : []),
		'import { createTestApp, testEnvironment } from "@getstrata/bootstrap/testing";',
		'import { createApp } from "../src/bootstrap/createApp.ts";',
		'',
		`// Set TEST_DATABASE_URL${rls ? ' and TEST_OPERATIONS_DATABASE_URL' : ''} for a dedicated, migrated test database.`,
		'',
		`const environment = testEnvironment(process.env, { rls: ${rls}${redisOptions} });`,
		'',
		'test.skipIf(!environment)("application HTTP composition", async () => {',
		'  const app = await createTestApp({',
		'    environment: environment!,',
		`    start: environment => createApp({ environment, migrate: false${rls ? ', testing: {}' : ''} }),`,
		'  });',
		'',
		'  try {',
		'    const response = await app.get("/ready");',
		'',
		'    expect(response.status).toBe(200);',
		'    expect(await response.json()).toMatchObject({ status: "ready" });',
		...(serverViews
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
		...(plan.decisions.cookie ? ['    await browser.withCsrf();'] : []),
		'    const invalid = await browser.postJson("/api/v1/auth/login", {});',
		'',
		'    expect(invalid.status).toBe(422);',
		'    await invalid.text();',
		...(rls
			? [
					'',
					'    const fixtures = app.app.testFixtures;',
					'',
					'    if (!fixtures) {',
					'      throw new Error("Missing test fixtures");',
					'    }',
					'',
					'    const { email, password } = await fixtures.users.create({ verified: true });',
					'',
					'    const login = await browser.postJson("/api/v1/auth/login", { email, password });',
					'',
					'    expect(login.status).toBe(200);',
					'    await login.text();',
				]
			: []),
		...(redisCache
			? [
					'',
					'    const cache = app.app.context.container.resolve(CORE_CACHE_TOKEN);',
					'',
					'    await cache.put("http-smoke-test", 42, 1000);',
					'    expect(await cache.get("http-smoke-test")).toBe(42);',
					'    await cache.forget("http-smoke-test");',
				]
			: []),
		'  } finally {',
		'    await app.stop();',
		'  }',
		'});',
		...(redisQueue
			? [
					'',
					'test.skipIf(!environment?.REDIS_URL)("Redis worker receives a dispatched job", async () => {',
					'  const app = await createApp({ environment, mode: "worker", migrate: false });',
					'',
					'  try {',
					'    let handled = false;',
					'',
					'    class SmokeJob extends Job<Record<string, never>> {',
					'      static override readonly jobName = "tests.redis-smoke";',
					'      override async handle(): Promise<void> {',
					'        handled = true;',
					'      }',
					'    }',
					'',
					'    app.registry.register(SmokeJob.jobName, () => new SmokeJob());',
					'    await app.queue.dispatch(new SmokeJob(), {});',
					'    expect(await app.worker.processNext()).toBe(true);',
					'    expect(handled).toBe(true);',
					'  } finally {',
					'    expect((await app.application.stop()).successful).toBe(true);',
					'  }',
					'}, 15000);',
				]
			: []),
		'',
	].join('\n');
}
