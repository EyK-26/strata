import { afterEach, expect, test } from 'bun:test';
import assert from 'node:assert/strict';

import { APP_PORT_CONFIG_KEY } from '@getstrata/bootstrap/config';
import type { Application } from '@getstrata/core/contracts/application';

import { createApplicationCachedJson } from '../../src/bootstrap/cachedJson';
import { type DefinedApplication, defineTestApplication } from '../helpers/definedApplication';
import { redisTest } from '../helpers/infrastructure';

const fixtures: DefinedApplication[] = [];

const owners: Application[] = [];

afterEach(async () => {
	for (const owner of owners.splice(0)) {
		await owner.stop({ reason: 'TEST_DONE' });
	}

	for (const fixture of fixtures.splice(0)) {
		await fixture.cleanup();
	}
});

async function boot(environment: Record<string, string | undefined>) {
	const fixture = await defineTestApplication({}, 'response_policy');

	fixtures.push(fixture);
	const input = { ...fixture.environment, ...environment };

	const startup = fixture.app.bootstrapApp({ environment: input });

	// The boot captured its environment when it was called; later edits change nothing.
	Object.assign(input, {
		FEATURE_ETAG: input.FEATURE_ETAG === 'false' ? 'true' : 'false',
		APP_KEY_PREFIX: 'retargeted',
		PORT: '4999',
	});
	const booted = await startup;

	owners.push(booted.application);

	return booted.context;
}

async function cachedJsonResponse(context: Awaited<ReturnType<typeof boot>>, value: number) {
	return createApplicationCachedJson(context.dependencies)(
		'response-policy',
		async () => ({ value }),
		[],
		new Request('https://fixture.test/'),
	);
}

test('FEATURE_ETAG=false turns off module cachedJson ETags; each application keeps its own policy', async () => {
	const enabled = await boot({ FEATURE_ETAG: 'true', PORT: '4101' });

	const disabled = await boot({ FEATURE_ETAG: 'false', PORT: '4102' });

	const withTag = await cachedJsonResponse(enabled, 1);

	const withoutTag = await cachedJsonResponse(disabled, 2);

	expect(withTag.headers.get('etag')).not.toBeNull();
	expect(withoutTag.headers.get('etag')).toBeNull();
	expect(await withoutTag.json()).toEqual({ value: 2 });
	expect(enabled.config.get(APP_PORT_CONFIG_KEY)).toBe(4101);
	expect(disabled.config.get(APP_PORT_CONFIG_KEY)).toBe(4102);
});

redisTest('two applications keep disjoint Redis cache namespaces', async () => {
	const nonce = crypto.randomUUID();

	const redis = { CACHE_DRIVER: 'redis', REDIS_URL: process.env.REDIS_URL };

	const first = await boot({ ...redis, APP_KEY_PREFIX: `config-one-${nonce}` });

	const second = await boot({ ...redis, APP_KEY_PREFIX: `config-two-${nonce}` });

	const one = first.dependencies.cache;

	const two = second.dependencies.cache;

	await one.remember('same-key', async () => 'first');
	await two.remember('same-key', async () => 'second');
	expect(await one.get('same-key')).toBe('first');
	expect(await two.get('same-key')).toBe('second');
	await one.flush();
	expect(await one.get('same-key')).toBeUndefined();
	expect(await two.get('same-key')).toBe('second');
	await two.flush();
});

test('each application authorizes metrics with the token its own boot captured', async () => {
	const servers: { url: URL; token: string; input: Record<string, string | undefined> }[] = [];

	for (const label of ['metrics_one', 'metrics_two']) {
		const fixture = await defineTestApplication({ metrics: true }, label);

		fixtures.push(fixture);
		const token = crypto.randomUUID();

		const input = { ...fixture.environment, METRICS_TOKEN: token };

		const startup = fixture.app.createAppServer({
			environment: input,
			server: { port: 0, native: { hostname: '127.0.0.1' } },
		});

		input.METRICS_TOKEN = crypto.randomUUID();
		const booted = await startup;

		owners.push(booted.application);
		servers.push({ url: new URL('/metrics', booted.server?.url), token, input });
	}

	const scrape = async (url: URL, bearer: string | undefined) => {
		const response = await fetch(url, {
			headers: bearer ? { authorization: `Bearer ${bearer}` } : {},
		});

		await response.text();

		return response.status;
	};

	const [first, second] = servers;

	assert.ok(first && second);
	expect(await scrape(first.url, undefined)).toBe(404);
	expect(await scrape(first.url, first.token)).toBe(200);
	expect(await scrape(first.url, first.input.METRICS_TOKEN)).toBe(404);
	expect(await scrape(first.url, second.token)).toBe(404);
	expect(await scrape(second.url, second.token)).toBe(200);
	expect(await scrape(second.url, first.token)).toBe(404);
});

test('server.idleConnectionGraceMs of an application reaches its web server', async () => {
	const fixture = await defineTestApplication({}, 'idle_grace');

	fixtures.push(fixture);

	await expect(
		fixture.app.createAppServer({
			environment: fixture.environment,
			server: { port: 0, native: { hostname: '127.0.0.1' }, idleConnectionGraceMs: -1 },
		}),
	).rejects.toThrow('Idle connection grace must be false or a non-negative number of ms.');
});
