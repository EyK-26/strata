import { expect, test } from 'bun:test';

import { createCacheStore } from '@getstrata/core/cache/createCacheStore';
import { CacheRepository, createGuardedCache } from '@getstrata/core/cache/repository';
import { SimpleCache } from '@getstrata/core/cache/simpleCache';

import { withCacheLock } from '../../src/core/cache/lock';

test('a late acquisition never invokes the callback and stale releases cannot succeed', async () => {
	for (const failure of ['renew', 'release']) {
		let calls = 0;

		const tokenSet = new Set<string>();

		const attempt = withCacheLock(
			async (action, key, token) => {
				expect(key).toBe('item');
				tokenSet.add(token);

				return action !== failure;
			},
			'item',
			1000,
			async () => {
				calls++;
			},
		);

		await expect(attempt).rejects.toThrow('ownership lost');
		expect(tokenSet.size).toBe(1);
		expect(calls).toBe(Number(failure === 'release'));
	}

	const cache = new SimpleCache();

	await expect(cache.lock('X'.repeat(4097), 5000, async () => {})).rejects.toThrow();
});

test('guarded refresh and lock run as owned operations', async () => {
	const backend = new CacheRepository(createCacheStore({ driver: 'array', ttlMs: 1000 }));

	const children: Promise<unknown>[] = [];

	const cache = createGuardedCache(backend, {
		assertActive() {},
		operation<T>(run: () => Promise<T> | T) {
			const child = Promise.resolve().then(run);

			children.push(child);

			return child;
		},
	});

	const work = async () => 25;

	await expect(cache.lock('', 5000, work)).rejects.toThrow('nonempty');
	children.length = 0;
	expect(await cache.lock('mutex', 5000, work)).toEqual({ acquired: true, value: 25 });
	expect(children.length).toBe(2);
	await backend.put('order', 24, 8000);
	children.length = 0;
	const hit = await cache.flexible('order', [10000, 50000], work);

	expect(hit.value).toBe(24);
	expect(hit.refresh).toBeDefined();
	expect(children.some((operation) => operation === hit.refresh)).toBeTrue();
	expect(await hit.refresh).toBe(25);
	expect(await backend.get('order')).toBe(25);
	await backend.close();
});
test('a concurrent release failure retains the original work error and both causes', async () => {
	const work = Error('work');

	const release = Error('release');

	const result = withCacheLock(
		async (action) => {
			if (action === 'release') {
				throw release;
			}

			return true;
		},
		'cache',
		2000,
		async () => {
			throw work;
		},
	);

	await expect(result).rejects.toMatchObject({ cause: work, errors: [work, release] });
});
