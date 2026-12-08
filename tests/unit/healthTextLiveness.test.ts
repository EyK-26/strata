import { describe, expect, test } from 'bun:test';

import { ServiceContainer } from '@getstrata/bootstrap/contracts';
import { createHealthRoutes } from '@getstrata/bootstrap/health';
import { CacheRepository } from '@getstrata/core/cache/repository';
import { SimpleCache } from '@getstrata/core/cache/simpleCache';
import { SimpleCacheStore } from '@getstrata/core/cache/simpleCacheStore';

import { createMockDependencies } from './testHelpers';

describe('text liveness probe without dependency pings', () => {
	test('answers plain-text ok without touching dependencies or evaluating extra data', async () => {
		const base = createMockDependencies(
			new ServiceContainer(),
			new CacheRepository(new SimpleCacheStore(new SimpleCache(60_000, 20))),
		);

		let invoked = false;

		const routes = createHealthRoutes(
			{
				...base,
				invoke: (...args) => {
					invoked = true;

					return base.invoke(...args);
				},
			},
			{
				healthFormat: 'text',
				extra: () => {
					throw new Error('Private data must not be evaluated');
				},
			},
		);

		const response = await routes['/health'](new Request('http://localhost/health'));

		expect(response.status).toBe(200);
		expect(await response.text()).toBe('ok');
		expect(response.headers.get('content-type')).toBe('text/plain; charset=utf-8');
		expect(response.headers.get('cache-control')).toBe('no-store');
		expect(invoked).toBe(false);
	});
});
