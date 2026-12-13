import { describe, expect, test } from 'bun:test';

import { RedisClient } from 'bun';

import { createCacheStore } from '../../src/core/cache/createCacheStore';
import RedisCacheStore, {
	DEFAULT_CACHE_NAMESPACE,
	type RedisCacheOptions,
} from '../../src/core/cache/redisCacheStore';
import { ScopedCacheStore } from '../../src/core/cache/scopedCacheStore';

const redisUrl = process.env.REDIS_URL?.trim() ?? '';

const suite = redisUrl ? describe : describe.skip;

const options = {
	leaseMs: 30,
	fillTimeoutMs: 2000,
	waitTimeoutMs: 4000,
	generationRetentionMs: 5000,
	pollMs: 10,
} satisfies RedisCacheOptions;

function gate() {
	let open!: () => void;

	const promise = new Promise<void>((resolve) => {
		open = resolve;
	});

	return { open, promise };
}

function fixture(settings: RedisCacheOptions = options) {
	const namespace = `cache-generations-${crypto.randomUUID()}:cache:v5:`;

	const store = new RedisCacheStore(redisUrl, 10_000, settings, namespace);

	const redis = new RedisClient(redisUrl);

	return {
		namespace,
		store,
		redis,
		async close() {
			try {
				await store.clear();
			} finally {
				store.close();
				redis.close();
			}
		},
	};
}

suite('Redis cache generation protocol', () => {
	test('ordinary reads work under an identity that cannot write or scan', async () => {
		const f = fixture();

		const user = `cache-reader-${crypto.randomUUID()}`;

		const password = crypto.randomUUID();

		const url = new URL(redisUrl);

		url.username = user;
		url.password = password;
		let reader: RedisCacheStore | undefined;

		try {
			await f.store.set('item', { value: 1 }, undefined, ['catalog']);
			await f.redis.send('ACL', [
				'SETUSER',
				user,
				'on',
				`>${password}`,
				`~${f.namespace}*`,
				'+get',
				'+type',
				'+eval_ro',
				'+ping',
				'+hello',
				'+select',
			]);
			reader = new RedisCacheStore(url.href, 10_000, options, f.namespace);
			expect(await reader.get('item')).toEqual({ value: 1 });
			expect(await reader.get('missing')).toBeUndefined();
			await expect(reader.set('item', 2)).rejects.toThrow();
			expect(await f.store.get('item')).toEqual({ value: 1 });
		} finally {
			reader?.close();
			await f.redis.send('ACL', ['DELUSER', user]);
			await f.close();
		}
	});

	test.each([15, 16, 17, 32, 33])(
		'entry and invalidation tag budgets are distinct at %s tags',
		async (count) => {
			const f = fixture();

			let scope: string | null = null;

			const cache = new ScopedCacheStore(f.store, () => scope);

			const tags = Array.from({ length: count }, (_, i) => `tag:${i}`);

			try {
				await cache.set('global', 'retained', null, tags.slice(0, 32));

				if (count <= 32) {
					await cache.set('global', count, null, tags);
				} else {
					await expect(cache.set('global', count, null, tags)).rejects.toThrow(
						'Cache entries support at most 32 tags',
					);
					expect(await cache.get('global')).toBe('retained');
				}

				scope = 'tenant:5';
				await cache.set('tenant', 'retained', null, tags.slice(0, 15));

				if (count <= 15) {
					await cache.set('tenant', count, null, tags);
				} else {
					await expect(cache.set('tenant', count, null, tags)).rejects.toThrow(
						'Tenant-scoped cache entries support at most 15 tags',
					);
					expect(await cache.get('tenant')).toBe('retained');
				}

				scope = null;
				expect(await cache.flushTags(tags)).toBeUndefined();
				expect(await cache.get('global')).toBeUndefined();
				scope = 'tenant:5';
				expect(await cache.get('tenant')).toBeUndefined();
			} finally {
				await f.close();
			}
		},
	);

	test.each(['deadline', 'close'] as const)(
		'a bypass shares loader capacity, signal and %s cancellation',
		async (stop) => {
			// The owner must survive the bypass deadline even when the event loop delays renewal.
			const f = fixture({ ...options, leaseMs: options.fillTimeoutMs });

			const bypass = new RedisCacheStore(
				redisUrl,
				10_000,
				{
					...options,
					fillTimeoutMs: 500,
					maxConcurrentLoads: 1,
				},
				f.namespace,
			);

			const started = gate();

			const finishOwner = gate();

			const late = gate();

			const pending = f.store.getOrSetTagged(
				'item',
				async () => {
					started.open();
					await finishOwner.promise;

					return 'owner';
				},
				Array.from({ length: 32 }, (_, i) => `owner:${i}`),
			);

			try {
				await started.promise;
				const bypassStarted = gate();

				let signal: AbortSignal | undefined;

				const loading = bypass
					.getOrSetTagged(
						'item',
						async (value) => {
							signal = value;
							bypassStarted.open();
							await late.promise;

							return 'bypass';
						},
						['extra'],
					)
					.catch((error: unknown) => error);

				await bypassStarted.promise;
				expect(signal).toBeInstanceOf(AbortSignal);
				let called = false;

				await expect(
					bypass.getOrSetTagged(
						'item',
						async () => {
							called = true;

							return 'second';
						},
						['another'],
					),
				).rejects.toThrow('local fill capacity');
				expect(called).toBe(false);

				if (stop === 'close') {
					bypass.close();
				}

				expect(await loading).toBeInstanceOf(Error);
				expect(signal?.aborted).toBe(true);
				expect(String(signal?.reason)).toContain(stop === 'close' ? 'closed' : 'deadline');
				late.open();
				finishOwner.open();
				expect(await pending).toBe('owner');
				expect(await f.store.get('item')).toBe('owner');
			} finally {
				late.open();
				finishOwner.open();
				await pending;
				bypass.close();
				await f.close();
			}
		},
	);

	test('namespace cutover does not read or clear the retired container format', async () => {
		const prefix = `cache-cutover-${crypto.randomUUID()}`;

		const previous = `${prefix}:cache:v4:`;

		const namespace = DEFAULT_CACHE_NAMESPACE.replace('strata:', `${prefix}:`);

		const hash = (value: string) => new Bun.CryptoHasher('sha256').update(value).digest('hex');

		const retired = `${previous}{${hash(previous)}}:entries`;

		const base = `${namespace}{${hash(namespace)}}:`;

		const redis = new RedisClient(redisUrl);

		const cache = createCacheStore({
			driver: 'redis',
			redisUrl,
			ttlMs: 1000,
			namespace,
			tenantScoped: false,
		});

		const raw = JSON.stringify({ payload: JSON.stringify('old'), tags: [] });

		try {
			expect(DEFAULT_CACHE_NAMESPACE).toBe('strata:cache:v5:');
			await redis.send('HSET', [retired, 'e:item', raw]);
			expect(await cache.get('item')).toBeUndefined();
			await cache.set('item', 'new');
			expect(await cache.get('item')).toBe('new');
			await cache.clear();
			expect(await cache.get('item')).toBeUndefined();
			expect(await redis.send('HGET', [retired, 'e:item'])).toBe(raw);
		} finally {
			await cache.close?.();
			await redis.del(
				retired,
				`${base}generation`,
				`${base}e:${hash('item')}`,
				`${base}g:prefix:${hash('item')}`,
			);
			redis.close();
		}
	});
});
