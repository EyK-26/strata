import { describe, expect, test } from 'bun:test';

import { createHealthRoutes } from '@getstrata/bootstrap/health';
import { CacheRepository } from '@getstrata/core/cache/repository';
import { SimpleCache } from '@getstrata/core/cache/simpleCache';
import { SimpleCacheStore } from '@getstrata/core/cache/simpleCacheStore';

import { ServiceContainer } from '../../src/core/contracts/container';

import { createMockDependencies } from './testHelpers';

describe('text liveness probe without dependency pings', () => {
	test('live only admits GET and HEAD without invoking dependencies', async () => {
		const base = createMockDependencies(new ServiceContainer());

		let invocations = 0;

		const routes = createHealthRoutes(
			{
				...base,
				invoke: async () => {
					invocations++;
					throw new Error('Liveness must not use persistence.');
				},
			},
			{ pingOnHealth: true },
		);

		try {
			for (const method of ['GET', 'HEAD', 'POST', 'OPTIONS']) {
				const response = routes['/live'](new Request('http://localhost/live', { method }));

				if (method === 'GET' || method === 'HEAD') {
					expect(response.status).toBe(200);
					expect(response.headers.get('cache-control')).toBe('no-store');
					expect(await response.text()).toBe(method === 'GET' ? 'ok' : '');
				} else {
					expect(response.status).toBe(405);
					expect(response.headers.get('allow')).toBe('GET, HEAD');
					expect(await response.json()).toEqual({
						error: 'Method Not Allowed',
						code: 'method_not_allowed',
					});
				}
			}

			expect(invocations).toBe(0);
		} finally {
			await routes.close();
		}
	});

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
