import { describe, expect, test } from 'bun:test';

import { createCacheStore } from '#core/cache/createCacheStore';

type CacheStore = ReturnType<typeof createCacheStore>;

function deferred<T>() {
	let resolve!: (value: T) => void;

	const promise = new Promise<T>((done) => {
		resolve = done;
	});

	return { promise, resolve };
}

const redisUrl = process.env.REDIS_URL?.trim() ?? '';

for (const driver of ['array', 'redis'] as const) {
	const suite = driver === 'redis' && !redisUrl ? describe.skip : describe;

	suite(`${driver} cache write safety`, () => {
		function store(capacity = 10): CacheStore {
			return createCacheStore({
				driver,
				ttlMs: 60_000,
				maxEntries: capacity,
				redisUrl,
				namespace: `write-safety-${crypto.randomUUID()}:`,
			});
		}

		async function usingStore(run: (cache: CacheStore) => Promise<void>, capacity = 10) {
			const cache = store(capacity);

			try {
				await run(cache);
			} finally {
				try {
					await cache.clear();
				} finally {
					await cache.close?.();
				}
			}
		}

		test('empty keys follow the driver storage policy', async () => {
			await usingStore(async (cache) => {
				await cache.set('', 1);
				await cache.set('new', 2);
				expect(await cache.get('')).toBe(driver === 'array' ? undefined : 1);
				expect(await cache.get('new')).toBe(2);
			}, 1);
		});

		test('explicit writes fence old fills and replace earlier tags', async () => {
			await usingStore(async (cache) => {
				const started = deferred<void>();

				const old = deferred<number>();

				if (!cache.getOrSetTagged) {
					throw new Error('Test store must support tags');
				}

				const pending = cache.getOrSetTagged(
					'stock',
					async () => {
						started.resolve();

						return old.promise;
					},
					['inventory'],
				);

				await started.promise;
				await cache.set('stock', 2);
				old.resolve(1);
				expect(await pending).toBe(1);
				expect(await cache.get('stock')).toBe(2);
				// The fenced fill's tags do not attach to the explicit write.
				expect(await cache.flushTags(['inventory'])).toBeUndefined();
				// A later write replaces the tags of the value it overwrites.
				await cache.set('stock', 3, undefined, ['inventory']);
				await cache.set('stock', 4, undefined, ['warehouse']);
				expect(await cache.flushTags(['inventory'])).toBeUndefined();
				expect(await cache.get('stock')).toBe(4);
				expect(await cache.flushTags(['warehouse'])).toBeUndefined();
				expect(await cache.get('stock')).toBeUndefined();
			});
		});

		test('an invalid write leaves the pending fill owner intact', async () => {
			await usingStore(async (cache) => {
				const started = deferred<void>();

				const result = deferred<number>();

				const pending = cache.getOrSetTagged(
					'item',
					async () => {
						started.resolve();

						return result.promise;
					},
					[],
				);

				await started.promise;
				await expect(cache.set('item', 2, NaN)).rejects.toThrow('ttlMs');
				result.resolve(1);
				expect(await pending).toBe(1);
				expect(await cache.get('item')).toBe(1);
			});
		});

		test('a failed loader releases ownership and permits a fresh tagged fill', async () => {
			await usingStore(async (cache) => {
				await expect(
					cache.getOrSetTagged(
						'item',
						async () => {
							throw new Error('upstream failed');
						},
						[],
					),
				).rejects.toThrow('upstream failed');
				expect(await cache.get('item')).toBeUndefined();

				if (!cache.getOrSetTagged) {
					throw new Error('Test store must support tags');
				}

				expect(await cache.getOrSetTagged('item', async () => 2, ['stock'])).toBe(2);
				expect(await cache.flushTags(['stock'])).toBeUndefined();
				expect(await cache.get('item')).toBeUndefined();
			});
		});

		test('every read is a fresh copy of the JSON of what was written', async () => {
			await usingStore(async (cache) => {
				const written = {
					at: new Date('2026-01-02T03:04:05.000Z'),
					map: new Map([['a', 1]]),
					absent: undefined,
					rows: [1, 2],
				};

				const stored = { at: '2026-01-02T03:04:05.000Z', map: {}, rows: [1, 2] };

				await cache.set('put', written);
				const loaded = await cache.getOrSetTagged('load', async () => written, []);

				// The caller that loads takes what its loader returned.
				expect(loaded).toBe(written);
				written.rows.push(3);

				for (const key of ['put', 'load']) {
					const first = await cache.get<typeof stored>(key);

					expect(first).toStrictEqual(stored);
					first?.rows.push(99);
					expect(await cache.get<typeof stored>(key)).toStrictEqual(stored);
					const hit = await cache.getOrSetTagged(key, async () => stored, []);

					hit.rows.push(99);
					expect(await cache.get<typeof stored>(key)).toStrictEqual(stored);
				}
			});
		});

		test('a value without JSON text is refused and leaves the entry', async () => {
			await usingStore(async (cache) => {
				await cache.set('item', 1);

				for (const value of [undefined, () => 1, Symbol('value')]) {
					await expect(cache.set('item', value)).rejects.toThrow(
						'Cache values must be JSON serializable.',
					);
					await expect(cache.getOrSetTagged('other', async () => value, [])).rejects.toThrow(
						'Cache values must be JSON serializable.',
					);
				}

				expect(await cache.get('item')).toBe(1);
				expect(await cache.get('other')).toBeUndefined();
			});
		});

		for (const ttl of [NaN, Infinity, -Infinity, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
			test(`invalid TTL ${ttl} rejects before mutation or loader invocation`, async () => {
				await usingStore(async (cache) => {
					await cache.set('item', 1);
					await expect(cache.set('item', 2, ttl)).rejects.toThrow('ttlMs');
					expect(await cache.get('item')).toBe(1);
					let calls = 0;

					for (const key of ['item', 'missing']) {
						await expect(
							cache.getOrSetTagged(
								key,
								async () => {
									calls++;

									return 3;
								},
								[],
								ttl,
							),
						).rejects.toThrow('ttlMs');
					}

					expect(calls).toBe(0);
					expect(await cache.get('missing')).toBeUndefined();
				});
			});
		}
	});
}
