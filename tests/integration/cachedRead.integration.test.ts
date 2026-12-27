import { expect, test } from 'bun:test';
import assert from 'node:assert/strict';

import { buildModuleRoutes } from '#bootstrap/buildModuleRoutes';
import { CORE_HTTP_CLEANUP_TOKEN } from '#bootstrap/config';
import type { AppModule } from '#bootstrap/contracts';
import { defineRoutes, get } from '#bootstrap/routes';
import { CacheRepository } from '#core/cache/repository';
import { SimpleCache } from '#core/cache/simpleCache';
import { SimpleCacheStore } from '#core/cache/simpleCacheStore';
import { setLanguages, t } from '#core/language/language';
import { LocalStorageDriver, StorageManager } from '#core/storage/storage';

import { ServiceContainer } from '../../src/core/contracts/container';
import { restoreEnvVar } from '../helpers/restoreEnv';
import { createMockDependencies } from '../unit/testHelpers';

async function withModuleServer(
	routes: NonNullable<AppModule['routes']>,
	verify: (url: URL, cache: CacheRepository) => Promise<void>,
	cache = new CacheRepository(new SimpleCacheStore(new SimpleCache())),
): Promise<void> {
	const tenancy = process.env.TENANCY_DRIVER;

	const etag = process.env.FEATURE_ETAG;

	process.env.TENANCY_DRIVER = 'none';
	process.env.FEATURE_ETAG = 'true';
	const cleanups: Array<() => void | Promise<void>> = [];

	const container = new ServiceContainer();

	container.set(CORE_HTTP_CLEANUP_TOKEN, (cleanup) => cleanups.push(cleanup));
	const dependencies = createMockDependencies(
		container,
		cache,
		new StorageManager(new LocalStorageDriver()),
	);

	const module: AppModule = { name: 'cached-read-contract', routes };

	let stopServer: (() => Promise<void>) | undefined;

	try {
		const built = buildModuleRoutes(dependencies, { apiPrefix: '/api', modules: [module] });

		const server = Bun.serve({
			hostname: '127.0.0.1',
			port: 0,
			// Bun's route handler type names its request; a compiled map's callbacks cannot.
			routes: built as never,
			fetch: () => new Response('missing', { status: 404 }),
		});

		stopServer = async () => {
			await server.stop(true);
		};
		await verify(server.url, cache);
	} finally {
		await stopServer?.();
		for (const cleanup of cleanups.reverse()) {
			await cleanup();
		}

		await cache.flush();
		await cache.close();
		restoreEnvVar('TENANCY_DRIVER', tenancy);
		restoreEnvVar('FEATURE_ETAG', etag);
	}
}

// The real route builder, its middleware, the real memory cache store and a listening Bun
// server. No database, Redis, mocked kernel or cache adapter.
for (const tagged of [false, true]) {
	test(`a cached read serves, validates and invalidates ${tagged ? 'tagged' : 'untagged'} JSON over HTTP`, async () => {
		let loads = 0;

		const routes = defineRoutes({
			cached: get('/cached', () => ({ loads: ++loads }), {
				cache: tagged ? { tags: ['reports'] } : {},
			}),
		});

		await withModuleServer(routes, async (url, cache) => {
			const path = new URL('/api/cached', url);

			const first = await fetch(path);

			expect(first.status).toBe(200);
			expect(loads).toBe(1);
			expect(first.headers.get('content-type')).toContain('application/json');
			expect(await first.json()).toEqual({ loads: 1 });
			expect(first.headers.get('cache-control')).toBe('private, must-revalidate');
			expect(first.headers.get('vary')).toContain('Authorization');
			expect(first.headers.get('vary')).toContain('X-Tenant-Id');
			expect(first.headers.get('x-request-id')).toBeTruthy();
			const version = first.headers.get('etag');

			assert(version);

			const unchanged = await fetch(path, { headers: { 'if-none-match': version } });

			expect(unchanged.status).toBe(304);
			expect(await unchanged.text()).toBe('');
			expect(unchanged.headers.get('etag')).toBe(version);
			expect(loads).toBe(1);

			if (tagged) {
				await cache.tags('reports').flush();
			} else {
				await cache.flush();
			}

			const changed = await fetch(path, { headers: { 'if-none-match': version } });

			expect(changed.status).toBe(200);
			expect(await changed.json()).toEqual({ loads: 2 });
			expect(changed.headers.get('etag')).not.toBe(version);
			expect(loads).toBe(2);
		});
	});
}

test('a cached read does not answer another language', async () => {
	const routes = defineRoutes({
		greeting: get('/greeting', () => ({ text: t('Home') }), { cache: {} }),
	});

	const german = { tag: 'de', messages: { Home: 'Start' } };

	const czech = { tag: 'cs', messages: { Home: 'Domů' } };

	try {
		await withModuleServer(routes, async (url) => {
			// Each request is served in the fixed language of the moment.
			for (const [language, text] of [
				[german, 'Start'],
				[czech, 'Domů'],
				[german, 'Start'],
			] as const) {
				setLanguages({ files: [german, czech], fixed: language, vary: [] });

				const response = await fetch(new URL('/api/greeting', url));

				expect(await response.json()).toEqual({ text });
			}
		});
	} finally {
		setLanguages();
	}
});

test('a cached read propagates a handler failure without storing it', async () => {
	let loads = 0;

	const routes = defineRoutes({
		failure: get(
			'/failure',
			() => {
				if (++loads === 1) {
					throw new Error('expected cache loader failure');
				}

				return { loads };
			},
			{ cache: {} },
		),
	});

	await withModuleServer(routes, async (url) => {
		const path = new URL('/api/failure', url);

		const failed = await fetch(path);

		expect(failed.status).toBe(500);
		await failed.text();
		expect(loads).toBe(1);
		const recovered = await fetch(path);

		expect(recovered.status).toBe(200);
		expect(await recovered.json()).toEqual({ loads: 2 });
		expect(await (await fetch(path)).json()).toEqual({ loads: 2 });
	});
});

test('a cached read stays on the replaced cache backend, under the policy read at boot', async () => {
	const calls = { tagged: 0, closed: 0 };

	class ObservedStore extends SimpleCacheStore {
		override getOrSetTagged<T>(...args: Parameters<SimpleCacheStore['getOrSetTagged']>) {
			calls.tagged += 1;

			return super.getOrSetTagged(...args) as Promise<T>;
		}

		async close() {
			calls.closed += 1;
		}
	}

	const backend = new CacheRepository(new ObservedStore(new SimpleCache()));

	const routes = defineRoutes({
		cached: get('/cached', () => ({ ok: true }), { cache: { tags: ['reports'] } }),
	});

	await withModuleServer(
		routes,
		async (url) => {
			process.env.FEATURE_ETAG = 'false';
			const response = await fetch(new URL('/api/cached', url));

			expect(response.status).toBe(200);
			expect(response.headers.get('etag')).toBeTruthy();
			expect(calls.tagged).toBe(1);
			// Stopping the server and the kernel leaves the application's backend open.
			expect(calls.closed).toBe(0);
		},
		backend,
	);

	expect(calls.closed).toBe(1);
});
