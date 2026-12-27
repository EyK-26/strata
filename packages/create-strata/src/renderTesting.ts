import type { Decisions } from './decisions.ts';

/** What `bun test` loads before the test files. */
export function renderBunfig(): string {
	return '[test]\npreload = ["./tests/setup.ts"]\n';
}

export function renderTestSetup(): string {
	return [
		'import { shareApplication } from "@getstrata/framework/testing";',
		'',
		'// Test files that ask for the same application share one, which stops after the last of them.',
		'shareApplication();',
		'',
	].join('\n');
}

/** The generated application's smoke test: a real boot, over a copy of its test database. */
export function renderHttpTest(decisions: Decisions): string {
	const { redis, redisQueue, redisCache, react } = decisions;

	return [
		react || redis
			? 'import { expect, test } from "bun:test";'
			: 'import { test } from "bun:test";',
		...(redisQueue ? ['import { bootApplication } from "@getstrata/framework/application";'] : []),
		'import { useApplication } from "@getstrata/framework/testing";',
		...(redisCache ? ['import { CACHE_TOKEN } from "@getstrata/framework/services";'] : []),
		...(redisQueue ? ['import { defineJob } from "@getstrata/framework/queue";'] : []),
		...(redisQueue ? ['import application from "../src/app.ts";'] : []),
		'',
		redis
			? '// The cache and queue run on the disposable Redis of TEST_REDIS_URL.\nconst app = useApplication({ redis: true });'
			: 'const app = useApplication();',
		'',
		'test("the application is ready", async () => {',
		'  (await app.get("/ready")).assertOk().assertJson({ status: "ready" });',
		'});',
		...(react
			? [
					'',
					'test("the home page renders", async () => {',
					'  const page = (await app.get("/", { headers: { accept: "text/html" } })).assertOk();',
					'',
					'  expect(page.headers.get("content-type")).toContain("text/html");',
					'  expect(page.text).toContain("<html");',
					'});',
				]
			: []),
		'',
		'test("a user signs in with an email and a password", async () => {',
		'  const { email, password } = await app.user();',
		'',
		'  (await app.post("/api/v1/auth/login", {}))',
		'    .assertInvalid("email", "password")',
		'    .assertJsonPath("code", "validation_failed");',
		'  (await app.post("/api/v1/auth/login", { email, password })).assertOk();',
		'});',
		...(redisCache
			? [
					'',
					'test("the cache keeps a value", async () => {',
					'  const cache = app.app.context.container.resolve(CACHE_TOKEN);',
					'',
					'  await cache.put("http-smoke-test", 42, 1000);',
					'  expect(await cache.get("http-smoke-test")).toBe(42);',
					'});',
				]
			: []),
		...(redisQueue
			? [
					'',
					'test("a Redis worker receives a dispatched job", async () => {',
					'  const worker = await bootApplication(application, {',
					'    environment: app.environment,',
					'    mode: "worker",',
					'  });',
					'',
					'  try {',
					'    let handled = false;',
					'',
					'    const SmokeJob = defineJob({',
					'      name: "tests.redis-smoke",',
					'      handle: () => {',
					'        handled = true;',
					'      },',
					'    });',
					'',
					'    worker.registry.register(SmokeJob.jobName, () => new SmokeJob());',
					'    await worker.queue.dispatch(new SmokeJob(), {});',
					'    expect(await worker.worker.processNext()).toBe(true);',
					'    expect(handled).toBe(true);',
					'  } finally {',
					'    expect((await worker.application.stop()).successful).toBe(true);',
					'  }',
					'}, 15000);',
				]
			: []),
		'',
	].join('\n');
}
