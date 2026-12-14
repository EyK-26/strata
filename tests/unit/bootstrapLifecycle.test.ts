import { expect, test } from 'bun:test';

import { CacheRepository } from '@getstrata/core/cache/repository';
import { SimpleCache } from '@getstrata/core/cache/simpleCache';
import { SimpleCacheStore } from '@getstrata/core/cache/simpleCacheStore';
import { createStorageDriver, StorageManager } from '@getstrata/core/storage/storage';

import { CORE_CONFIG_TOKEN, REDIS_URL_CONFIG_KEY } from '../../src/bootstrap/config';
import { ConfigStore, ServiceContainer } from '../../src/bootstrap/contracts';
import {
	createHealthProbeRuntime,
	createHealthRoutes,
	type HealthProbeRuntime,
} from '../../src/bootstrap/health';
import App from '../helpers/contextServer';

import { createMockDependencies } from './testHelpers';

test('a minimal application can serve and stop without a logger provider', async () => {
	const app = new App({
		connection: 'main',
		port: 0,
		native: { hostname: '127.0.0.1' },
		definition: { providers: [] },
		providers: [
			{
				name: 'minimal.dependencies',
				register({ dependencies, container, onCleanup }) {
					const cache = new CacheRepository(new SimpleCacheStore(new SimpleCache(60_000, 20)));

					dependencies.cache = cache;
					dependencies.storage = new StorageManager(
						createStorageDriver({ driver: 'local', rootDirectory: 'storage' }),
					);
					const config = new ConfigStore();

					config.set(REDIS_URL_CONFIG_KEY, '');
					container.set(CORE_CONFIG_TOKEN, config);
					onCleanup(() => cache.close());
				},
			},
		],
	});

	try {
		const starting = app.serve();

		await starting;
		expect(app.serve()).toBe(starting);
	} finally {
		expect((await app.stop()).successful).toBe(true);
	}
});

test('an already-aborted health waiter cannot expose healthy probe metadata', async () => {
	let reads = 0;

	let closed = 0;

	const probes: HealthProbeRuntime = {
		hasSchema: true,
		available: () => true,
		check: async () => {
			reads++;

			return { ready: true, checks: { database: 'ok' } };
		},
		schema: async () => true,
		extra: async () => ({ privateProbe: 'must not escape' }),
		stop() {},
		drain: async () => {},
		close: async () => {
			closed++;
		},
	};

	const routes = createHealthRoutes(createMockDependencies(new ServiceContainer()), {
		probes,
		pingOnHealth: true,
	});

	try {
		const response = await routes['/health'](
			new Request('https://health.invalid/', {
				signal: AbortSignal.abort(new Error('caller left')),
			}),
		);

		expect(response.status).toBe(503);
		expect(await response.json()).toEqual({
			status: 'error',
			checks: { database: 'error', redis: 'error', schema: 'error' },
		});
		expect(reads).toBe(1);
		expect(closed).toBe(0);
	} finally {
		await routes.close();
	}
	expect(closed).toBe(1);
});

for (const closeFails of [false, true]) {
	const name = `health closes a client acquired during shutdown (close failure: ${closeFails})`;

	test(name, async () => {
		let runtime: HealthProbeRuntime | undefined;

		let closes = 0;

		let pings = 0;

		const failure = new Error('native close failed');

		runtime = createHealthProbeRuntime({
			invoke: async () => {
				throw new Error('database unavailable');
			},
			redisUrl: 'redis://fixture.invalid',
			createRedisClient: () => {
				runtime?.stop();

				return {
					ping: async () => {
						pings++;

						return 'PONG';
					},
					close() {
						closes++;

						if (closeFails) {
							throw failure;
						}
					},
				};
			},
		});

		const result = await runtime.check();

		expect(result.ready).toBe(false);
		expect(result.checks.redis).toBe('error');
		expect(pings).toBe(0);
		expect(closes).toBe(1);
		expect(runtime.available()).toBe(false);

		if (closeFails) {
			await expect(runtime.close()).rejects.toBe(failure);
		} else {
			await runtime.close();
		}

		expect(closes).toBe(1);
	});
}
