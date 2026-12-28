import { describe, expect, test } from 'bun:test';

import { createCacheStore } from '#core/cache/createCacheStore';

describe('createCacheStore', () => {
	test('rejects options that are not a plain data record', () => {
		for (const options of [null, undefined, 'array', 42, []]) {
			expect(() => createCacheStore(options as never)).toThrow(
				new TypeError('Cache options must be a plain data record.'),
			);
		}
	});

	test('creates an array-backed cache store by default', async () => {
		const store = createCacheStore({
			driver: 'array',
			ttlMs: 1_000,
			maxEntries: 10,
		});

		await store.set('key', 'value');
		expect(await store.get<string>('key')).toBe('value');
	});

	test('refuses a driver it does not know', () => {
		expect(() => createCacheStore({ driver: 'memcached' as never, ttlMs: 1_000 })).toThrow(
			'Unknown cache driver.',
		);
	});

	test('a workspace-scoped store refuses an empty lock name', async () => {
		const store = createCacheStore({ driver: 'array', ttlMs: 1_000 });

		await expect(store.lock('', 1_000, async () => 1)).rejects.toThrow('nonempty lock name');
	});

	test('requires REDIS_URL when the redis driver is selected', () => {
		expect(() =>
			createCacheStore({
				driver: 'redis',
				ttlMs: 1_000,
				maxEntries: 10,
			}),
		).toThrow('CACHE_DRIVER="redis" requires REDIS_URL to be set.');
	});

	test('creates a redis-backed cache store when configured', async () => {
		const redisUrl = process.env.REDIS_URL;

		if (!redisUrl) {
			return;
		}

		const store = createCacheStore({
			driver: 'redis',
			ttlMs: 1_000,
			maxEntries: 10,
			redisUrl,
			namespace: `cache-factory-${crypto.randomUUID()}:cache:v7:`,
		});

		try {
			await store.set('redis-key', { ok: true }, undefined, ['demo']);
			expect(await store.get<{ ok: boolean }>('redis-key')).toEqual({ ok: true });

			expect(await store.flushTags(['demo'])).toBeUndefined();
			expect(await store.get('redis-key')).toBeUndefined();
		} finally {
			try {
				await store.clear();
			} finally {
				await store.close?.();
			}
		}
	});
});
