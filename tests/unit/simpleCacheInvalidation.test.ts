import { expect, test } from 'bun:test';

import { createCacheStore } from '@getstrata/core/cache/createCacheStore';
import { CacheRepository } from '@getstrata/core/cache/repository';
import { SimpleCache } from '@getstrata/core/cache/simpleCache';

function deferred<T>() {
	let resolve!: (value: T) => void;

	const promise = new Promise<T>((done) => {
		resolve = done;
	});

	return { promise, resolve };
}

async function beforeOlderFill(pending: Promise<number>) {
	return Promise.race([
		pending,
		new Promise<never>((_, reject) =>
			setImmediate(() => reject(new Error('Fresh local lookup joined the invalidated fill.'))),
		),
	]);
}

for (const invalidation of ['forget', 'clear', 'prefix', 'tag'] as const) {
	test(`${invalidation} fences an older local fill`, async () => {
		const cache = new CacheRepository(
			createCacheStore({ driver: 'array', ttlMs: 60_000, maxEntries: 100 }),
		);

		const started = deferred<void>(),
			result = deferred<number>();

		const scope = invalidation === 'tag' ? cache.tags('inventory') : cache;

		const pending = scope.remember('inventory/41', async () => {
			started.resolve();

			return result.promise;
		});

		await started.promise;

		if (invalidation === 'forget') {
			await cache.forget('inventory/41');
		} else if (invalidation === 'clear') {
			await cache.clear();
		} else if (invalidation === 'prefix') {
			await cache.invalidateByPrefix('inventory/41');
		} else {
			await cache.tags('inventory').flush();
		}

		result.resolve(10);
		expect(await pending).toBe(10);
		let reads = 0;

		expect(
			await scope.remember('inventory/41', async () => {
				reads++;

				return 9;
			}),
		).toBe(9);
		expect(reads).toBe(1);
		await cache.close();
	});
}

test('retired completion cannot replace a newer fill or remove its coalescing owner', async () => {
	const cache = new CacheRepository(
		createCacheStore({ driver: 'array', ttlMs: 60_000, maxEntries: 100 }),
	);

	const old = deferred<number>(),
		fresh = deferred<number>();

	const first = cache.remember('item', async () => old.promise);

	await cache.forget('item');
	const second = cache.remember('item', async () => fresh.promise);

	old.resolve(1);
	expect(await first).toBe(1);
	let duplicate = 0;

	const third = cache.remember('item', async () => {
		duplicate++;

		return 3;
	});

	fresh.resolve(2);
	expect(await second).toBe(2);
	expect(await third).toBe(2);
	expect(duplicate).toBe(0);
	expect(await cache.get('item')).toBe(2);
});

test('a tag invalidated after fill admission cannot attach to that older fill', async () => {
	const cache = new CacheRepository(
		createCacheStore({ driver: 'array', ttlMs: 60_000, tenantScoped: false }),
	);

	const old = deferred<number>();

	const started = deferred<void>();

	const first = cache.tags('original').remember('row', async () => {
		started.resolve();

		return old.promise;
	});

	await started.promise;
	await cache.tags('new-tag').flush();
	let refreshed = 0;

	const second = cache.tags('new-tag').remember('row', async () => {
		refreshed++;

		return 2;
	});

	expect(await beforeOlderFill(second)).toBe(2);
	old.resolve(1);
	expect(await first).toBe(1);
	expect(refreshed).toBe(1);
	expect(await cache.get('row')).toBe(2);
	await cache.tags('new-tag').flush();
	expect(await cache.get('row')).toBeUndefined();
	await cache.close();
});

test('tag invalidation history is retained while an unrelated fill is active', async () => {
	const cache = new CacheRepository(
		createCacheStore({ driver: 'array', ttlMs: 60_000, tenantScoped: false }),
	);

	const old = deferred<number>();

	const started = deferred<void>();

	const first = cache.tags('a').remember('row', async () => {
		started.resolve();

		return old.promise;
	});

	await started.promise;
	await cache.tags('b').flush();
	await cache.remember('other', async () => 3);
	expect(await beforeOlderFill(cache.tags('b').remember('row', async () => 2))).toBe(2);
	old.resolve(1);
	expect(await first).toBe(1);
	expect(await cache.get('row')).toBe(2);
	await cache.close();
});

test('invalidation history pressure retires fills and preserves unrelated values', async () => {
	const cache = new SimpleCache(60_000, 1);

	const old = deferred<number>();

	const started = deferred<void>();

	const first = cache.getOrSetTagged(
		'pending',
		async () => {
			started.resolve();

			return old.promise;
		},
		['original'],
	);

	await started.promise;
	cache.set('resident', 9, null, ['kept']);
	cache.flushTags(Array.from({ length: 33 }, (_, index) => `unrelated-${index}`));
	expect(cache.get('resident')).toBe(9);
	old.resolve(1);
	expect(await first).toBe(1);
	expect(cache.get('pending')).toBeUndefined();
	expect(await cache.getOrSetTagged('pending', async () => 2, ['original'])).toBe(2);
});
