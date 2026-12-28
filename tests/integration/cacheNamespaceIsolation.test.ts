import { describe, expect, test } from 'bun:test';

import { createCacheStore } from '#core/cache/createCacheStore';
import { CacheRepository } from '#core/cache/repository';
import { SimpleCache } from '#core/cache/simpleCache';
import type { CacheStore } from '#core/cache/store';
import { resolveWorkspaceCacheScope, runInCacheScope } from '#core/cache/workspaceCacheScope';
import { createJobLock } from '#core/queue/jobLock';
import { runWithWorkspace, type WorkspaceContext } from '#core/workspace/workspaceContext';

import { DEFAULT_CACHE_NAMESPACE } from '../../src/core/cache/redisCacheStore';
import { ScopedCacheStore } from '../../src/core/cache/scopedCacheStore';

/**
 * Generated operations across the application-wide cache and several workspace partitions,
 * checked against a model in which partitions share nothing except the documented
 * cross-partition flush. Keys and tags are built from the pieces the store's own namespaces
 * use, so any spelling that reaches another partition's physical name shows up as a
 * difference from the model. Failures name the seed and step to replay.
 */
const redisUrl = process.env.REDIS_URL?.trim() ?? '';

type Partition = 'global' | number;

const PARTITIONS: readonly Partition[] = ['global', 1, 5, 12];

const PIECES = [
	'global',
	'workspace',
	'scope',
	'*',
	'tag',
	'all',
	'1',
	'5',
	'12',
	'orders',
	'report',
];

/** Deterministic PRNG (mulberry32) so a failing seed replays exactly. */
function random(seed: number): () => number {
	let state = seed >>> 0;

	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let value = Math.imul(state ^ (state >>> 15), 1 | state);

		value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;

		return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
	};
}

interface Entry {
	value: number;
	tags: Set<string>;
}

class Model {
	private readonly partitions = new Map<Partition, Map<string, Entry>>(
		PARTITIONS.map((partition) => [partition, new Map()]),
	);

	private entries(partition: Partition): Map<string, Entry> {
		return this.partitions.get(partition) ?? new Map();
	}

	get(partition: Partition, key: string): number | undefined {
		return this.entries(partition).get(key)?.value;
	}

	/** A write stores exactly its own tags; tags of the earlier value do not carry over. */
	set(partition: Partition, key: string, value: number, tags: readonly string[]): void {
		this.entries(partition).set(key, { value, tags: new Set(tags) });
	}

	/**
	 * A tagged remember is served by the stored value only when that value carries every
	 * requested tag; otherwise the loaded value replaces it, with the requested tags.
	 */
	remember(partition: Partition, key: string, value: number, tags: readonly string[]): number {
		const stored = this.entries(partition).get(key);

		if (stored && tags.every((tag) => stored.tags.has(tag))) {
			return stored.value;
		}

		this.set(partition, key, value, tags);

		return value;
	}

	invalidate(partition: Partition, key: string): boolean {
		return this.entries(partition).delete(key);
	}

	/** Prefix invalidation matches the key itself and its `?query` variants. */
	invalidateByPrefix(partition: Partition, prefix: string): number {
		const entries = this.entries(partition);

		let removed = 0;

		for (const key of [...entries.keys()]) {
			if (key === prefix || key.startsWith(`${prefix}?`)) {
				entries.delete(key);
				removed++;
			}
		}

		return removed;
	}

	/** A workspace flush stays in its partition; an application-wide flush reaches every one. */
	flushTags(partition: Partition, tags: readonly string[]): number {
		let removed = 0;

		for (const target of partition === 'global' ? PARTITIONS : [partition]) {
			const entries = this.entries(target);

			for (const [key, entry] of [...entries]) {
				if (tags.some((tag) => entry.tags.has(tag))) {
					entries.delete(key);
					removed++;
				}
			}
		}

		return removed;
	}

	/** A workspace clear empties its partition; an application-wide clear empties everything. */
	clear(partition: Partition): void {
		for (const target of partition === 'global' ? PARTITIONS : [partition]) {
			this.entries(target).clear();
		}
	}
}

const workspace = (id: number): WorkspaceContext => ({ id, slug: `t${id}` });

function within<T>(partition: Partition, work: () => Promise<T>): Promise<T> {
	return partition === 'global'
		? work()
		: Promise.resolve(runWithWorkspace(workspace(partition), work));
}

async function exercise(store: CacheStore, seed: number, steps: number): Promise<void> {
	const next = random(seed);

	const pick = <T>(values: readonly T[]): T => values[Math.floor(next() * values.length)] as T;

	const base = (): string =>
		Array.from({ length: 1 + Math.floor(next() * 3) }, () => pick(PIECES)).join(':');

	const workspaces = PARTITIONS.filter((partition) => partition !== 'global');

	// Each base name also appears spelled as the store's own physical names: another
	// partition's key, the application-wide namespace, a query variant (prefix invalidation),
	// and a leading `2` that would turn workspace 1's partition into workspace 12's.
	const keys = Array.from({ length: 8 }, base).flatMap((name) => [
		name,
		`2${name}`,
		`${name}?page=1`,
		`workspace:${pick(workspaces)}:${name}`,
		`global:${name}`,
	]);

	// Tags likewise: another partition's tag, the cross-partition alias, the application-wide
	// tag namespace and a partition's membership tag.
	const tags = Array.from({ length: 4 }, base).flatMap((name) => [
		name,
		`workspace:${pick(workspaces)}:tag:${name}`,
		`scope:*:tag:${name}`,
		`global:tag:${name}`,
		`workspace:${pick(workspaces)}:all`,
	]);

	const model = new Model();

	let value = 0;

	const verifyAll = async (step: number) => {
		for (const partition of PARTITIONS) {
			for (const key of keys) {
				const actual = await within(partition, () => store.get<number>(key));

				expect({ seed, step, partition, key, value: actual }).toEqual({
					seed,
					step,
					partition,
					key,
					value: model.get(partition, key),
				});
			}
		}
	};

	for (let step = 0; step < steps; step++) {
		const partition = pick(PARTITIONS);

		const key = pick(keys);

		const roll = next();

		const context = { seed, step, partition, key };

		if (roll < 0.45) {
			const chosen = [...new Set([pick(tags), pick(tags)])].slice(0, 1 + Math.floor(next() * 2));

			value++;
			await within(partition, () => store.set(key, value, null, chosen));
			model.set(partition, key, value, chosen);
		} else if (roll < 0.55) {
			const chosen = [...new Set([pick(tags), pick(tags)])].slice(0, Math.floor(next() * 3));

			value++;
			const loaded = value;

			const returned = await within(partition, () =>
				store.getOrSetTagged(key, async () => loaded, chosen),
			);

			expect({ ...context, op: 'remember', tags: chosen, returned }).toEqual({
				...context,
				op: 'remember',
				tags: chosen,
				returned: model.remember(partition, key, loaded, chosen),
			});
		} else if (roll < 0.7) {
			const removed = await within(partition, () => store.invalidate(key));

			expect({ ...context, op: 'invalidate', removed }).toEqual({
				...context,
				op: 'invalidate',
				removed: model.invalidate(partition, key),
			});
		} else if (roll < 0.8) {
			const prefix = key.replace(/\?.*/, '');

			expect(await within(partition, () => store.invalidateByPrefix(prefix))).toBeUndefined();
			model.invalidateByPrefix(partition, prefix);
		} else if (roll < 0.97) {
			const chosen = [pick(tags)];

			expect(await within(partition, () => store.flushTags(chosen))).toBeUndefined();
			model.flushTags(partition, chosen);
		} else {
			await within(partition, () => store.clear());
			model.clear(partition);
		}

		if (step % 10 === 9) {
			await verifyAll(step);
		}
	}

	await verifyAll(steps);
}

const SEEDS = [1, 2, 3, 4, 5];

describe('cache partitions stay isolated under generated operations', () => {
	for (const seed of SEEDS) {
		test(`array store, seed ${seed}`, async () => {
			await exercise(
				new ScopedCacheStore(new SimpleCache(60_000, 10_000), resolveWorkspaceCacheScope),
				seed,
				300,
			);
		});
	}

	for (const seed of SEEDS.slice(0, 2)) {
		(redisUrl ? test : test.skip)(`redis store, seed ${seed}`, async () => {
			const store = createCacheStore({
				driver: 'redis',
				ttlMs: 60_000,
				maxEntries: 10_000,
				redisUrl,
				namespace: `namespace-isolation-${crypto.randomUUID()}:cache:v7:`,
			});

			try {
				await exercise(store, seed, 150);
			} finally {
				await store.clear();
				await store.close?.();
			}
		});
	}
});

for (const driver of ['array', 'redis'] as const) {
	(driver === 'array' || redisUrl ? test : test.skip)(
		`${driver} keeps the framework route entries out of reach of application writes`,
		async () => {
			const namespace = `reserved-${crypto.randomUUID()}:`;

			const cache = new CacheRepository(
				createCacheStore({ driver, ttlMs: 60_000, redisUrl, namespace }),
			);

			const key = 'strata:route:api.stats:abc';

			const load = async () => 'forged';

			try {
				for (const write of [
					() => cache.put(key, 'forged'),
					() => cache.forever(key, 'forged'),
					() => cache.remember(key, load),
					() => cache.flexible(key, [1, 1000], load),
					() => cache.lock(key, 1000, load),
					() => cache.tags('t').put(key, 'forged'),
					() => cache.tags('t').forever(key, 'forged'),
					() => cache.tags('t').remember(key, load),
				]) {
					await expect(write()).rejects.toThrow('reserved');
				}

				expect(await cache.get(key)).toBeUndefined();
				await cache.frameworkEntries().put(key, 'stored');
				expect(await cache.get(key)).toBe('stored');
				// Removing an entry only makes the route compute it again.
				expect(await cache.forget(key)).toBeTrue();
			} finally {
				await cache.flush();
				await cache.close();
			}
		},
	);
}

for (const driver of ['array', 'redis'] as const) {
	(driver === 'array' || redisUrl ? test : test.skip)(
		`${driver} job locks are apart from cache locks, cache flushes and other applications`,
		async () => {
			const app = `job-lock-${crypto.randomUUID()}`;

			const shared = driver === 'redis' ? { redisUrl } : {};

			const cache = new CacheRepository(
				createCacheStore({ driver, ttlMs: 60_000, redisUrl, namespace: `${app}:cache:v7:` }),
			);

			const locks = createJobLock({ ...shared, app });

			const peer = driver === 'redis' ? createJobLock({ ...shared, app }) : locks;

			const stranger = createJobLock({ ...shared, app: `${app}-2` });

			const done = async () => 'done';

			const free = { acquired: true, value: 'done' } as const;

			try {
				const held = await locks.lock('orders', 5000, async ({ assertOwnership }) => {
					expect(await cache.lock('orders', 5000, done)).toEqual(free);
					await cache.flush();
					expect(await peer.lock('orders', 5000, done)).toEqual({ acquired: false });
					expect(await peer.lock('invoices', 5000, done)).toEqual(free);
					expect(await stranger.lock('orders', 5000, done)).toEqual(free);
					await assertOwnership();

					if (driver === 'redis') {
						const id = new Bun.CryptoHasher('sha256').update('orders').digest('hex');

						expect(await Bun.redis.keys(`${app}:job-lock:*`)).toEqual([`${app}:job-lock:${id}`]);
					}

					return 'done';
				});

				expect(held).toEqual(free);
				expect(await peer.lock('orders', 5000, done)).toEqual(free);
			} finally {
				for (const lock of [locks, peer, stranger]) {
					lock.close();
				}

				await cache.close();
			}
		},
	);
}

test('the default cache namespace selects the per-entry stored format', () => {
	expect(DEFAULT_CACHE_NAMESPACE).toBe('strata:cache:v7:');
});
for (const driver of ['array', 'redis'] as const) {
	(driver === 'array' || redisUrl ? test : test.skip)(
		`${driver} scoped lock, stale refresh and ownership fencing`,
		async () => {
			const options = { driver, ttlMs: 1000, redisUrl, namespace: `flex-${crypto.randomUUID()}:` };

			const cache = new CacheRepository(createCacheStore(options));

			const peer = driver === 'redis' ? new CacheRepository(createCacheStore(options)) : cache;

			const held = async () => 'done';

			try {
				await cache.put('workspace:1:orders', 'independent');
				await runInCacheScope('workspace:1', async () => {
					expect(
						await cache.lock('orders', 5000, async ({ signal, assertOwnership }) => {
							expect(signal.aborted).toBeFalse();
							await assertOwnership();
							await cache.put('orders', 'ordinary');
							await cache.flush();
							expect(await peer.lock('orders', 5000, held)).toEqual({ acquired: false });
							expect(
								await runInCacheScope('workspace:2', () => peer.lock('orders', 5000, held)),
							).toEqual({ acquired: true, value: 'done' });

							return 42;
						}),
					).toEqual({ acquired: true, value: 42 });
					await expect(
						cache.lock('orders', 5000, async () => {
							throw Error('handler');
						}),
					).rejects.toThrow('handler');
					expect(await peer.lock('orders', 5000, held)).toEqual({ acquired: true, value: 'done' });
				});
				expect(await cache.get('workspace:1:orders')).toBe('independent');
				for (const size of [4063, 4064]) {
					expect((await cache.lock('W'.repeat(size), 5000, held)).acquired).toBeTrue();
				}

				await expect(cache.lock('W'.repeat(4065), 5000, held)).rejects.toThrow();
				for (const ms of [0, -5, 2 ** 31]) {
					await expect(cache.lock('ok', ms, held)).rejects.toThrow();
				}

				const window = [50000, 120000] as const;

				let loads = 0;

				const loader = async () => ++loads;

				for (const invalid of [
					[-1, 2],
					[5, 5],
					[2, 1],
					[0.2, 2],
				] as const) {
					await expect(cache.flexible('fresh', invalid, loader)).rejects.toThrow();
				}

				expect((await cache.flexible('fresh', window, loader)).value).toBe(1);
				expect((await peer.flexible('fresh', window, loader)).value).toBe(1);
				expect(loads).toBe(1);
				for (const fence of [false, true]) {
					const pending = Promise.withResolvers<number>();

					await cache.put('orders', 11, 30000);
					const stale = await cache.flexible('orders', window, async () => pending.promise);

					expect(stale.value).toBe(11);
					expect(stale.refresh).toBeDefined();
					const waiting = await peer.flexible('orders', window, loader);

					expect(waiting.value).toBe(11);
					expect(waiting.refresh).toBeUndefined();

					if (fence) {
						await peer.put('orders', 40);
					}

					pending.resolve(26);
					await stale.refresh;
					expect(await cache.get('orders')).toBe(fence ? 40 : 26);
				}

				await cache.put('orders', 14, 30000);
				const failure = await cache.flexible('orders', window, async () => {
					throw Error('refresh error');
				});

				await expect(failure.refresh).rejects.toThrow('refresh error');
				expect(await cache.get('orders')).toBe(14);

				// Two callers of an empty entry whose values are never fresh: both get the first.
				const filling = Promise.withResolvers<void>();

				const filled = Promise.withResolvers<number>();

				const first = cache.flexible('never fresh', [0, 60_000], () => {
					filling.resolve();

					return filled.promise;
				});

				await filling.promise;
				const second = peer.flexible('never fresh', [0, 60_000], async (): Promise<number> => {
					throw Error('second load');
				});

				filled.resolve(7);
				expect((await first).value).toBe(7);
				expect((await second).value).toBe(7);
			} finally {
				await cache.flush();
				await cache.close();

				if (peer !== cache) {
					await peer.close();
				}
			}
		},
	);
}

(redisUrl ? test : test.skip)(
	'invalidating a redis stale refresh aborts its loader when the next renewal confirms loss',
	async () => {
		const cache = new CacheRepository(
			createCacheStore({
				driver: 'redis',
				redisUrl,
				namespace: `flex-loss-${crypto.randomUUID()}:`,
				ttlMs: 5000,
				redis: { leaseMs: 1500 },
			}),
		);

		try {
			await cache.put('old', 5);
			const entered = Promise.withResolvers<void>();

			const stale = await cache.flexible('old', [5000, 60000], async (signal) => {
				entered.resolve();
				await new Promise<void>((resolve) =>
					signal?.addEventListener('abort', () => resolve(), { once: true }),
				);

				return 6;
			});

			await entered.promise;
			await cache.forget('old');
			await expect(stale.refresh).rejects.toThrow('lost its lease');
			expect(await cache.get('old')).toBeUndefined();
		} finally {
			await cache.close();
		}
	},
);
