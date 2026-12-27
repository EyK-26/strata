import { describe, expect, test } from 'bun:test';

import { ServiceContainer } from '../../src/core/contracts/container';

import { createMockCache, createMockDependencies, mockFetch } from './testHelpers';

describe('testHelpers', () => {
	test('createMockCache default implementation satisfies the cache contract', async () => {
		const cache = createMockCache();

		expect(await cache.get('key')).toBeUndefined();
		expect(await cache.remember('key', async () => 'remembered')).toBe('remembered');
		expect(await cache.forget('key')).toBe(true);
		expect(await cache.flush()).toBeUndefined();
		expect(await cache.invalidateByPrefix('prefix:')).toBeUndefined();

		const tagged = cache.tags('reports');

		expect(await tagged.remember('tagged', async () => 'tagged-value')).toBe('tagged-value');
		expect(await tagged.flush()).toBeUndefined();
	});

	test('createMockCache accepts overrides', async () => {
		const cache = createMockCache({
			get: async () => 'cached' as never,
			forget: async () => false,
			flush: async () => undefined,
			invalidateByPrefix: async () => undefined,
		});

		expect((await cache.get('key')) as string | undefined).toBe('cached');
		expect(await cache.remember('key', async () => 'remembered')).toBe('remembered');
		expect(await cache.forget('key')).toBe(false);
		expect(await cache.flush()).toBeUndefined();
		expect(await cache.invalidateByPrefix('prefix:')).toBeUndefined();

		const tagged = cache.tags('reports');

		expect(await tagged.remember('tagged', async () => 'tagged-value')).toBe('tagged-value');
		expect(await tagged.flush()).toBeUndefined();
	});

	test('createMockDependencies wraps container, cache, and storage', () => {
		const container = new ServiceContainer();

		const cache = createMockCache({ forget: async () => false });

		const dependencies = createMockDependencies(container, cache);

		expect(dependencies.container).toBe(container);
		expect(dependencies.cache).toBe(cache);
		expect(dependencies.storage).toBeDefined();
	});

	test('mockFetch returns the provided implementation as fetch', async () => {
		const fetchImpl = mockFetch(async () => new Response('ok'));

		await expect(fetchImpl('https://example.test')).resolves.toMatchObject({
			status: 200,
		});
	});
});
