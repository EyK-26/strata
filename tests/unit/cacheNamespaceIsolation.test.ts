import { describe, expect, test } from 'bun:test';

import { createCacheStore } from '@getstrata/core/cache/createCacheStore';
import { SimpleCache } from '@getstrata/core/cache/simpleCache';
import { SimpleCacheStore } from '@getstrata/core/cache/simpleCacheStore';
import type { CacheStore } from '@getstrata/core/cache/store';
import { resolveTenantCacheScope } from '@getstrata/core/cache/tenantCacheScope';
import { runWithTenant, type TenantContext } from '@getstrata/core/tenant/tenantContext';

import { ScopedCacheStore } from '../../src/core/cache/scopedCacheStore';

/**
 * Generated operations across the application-wide cache and several tenant partitions,
 * checked against a model in which partitions share nothing except the documented
 * cross-partition flush. Keys and tags are built from the pieces the store's own namespaces
 * use, so any spelling that reaches another partition's physical name shows up as a
 * difference from the model. Failures name the seed and step to replay.
 */
const redisUrl = process.env.REDIS_URL?.trim() ?? '';

type Partition = 'global' | number;

const PARTITIONS: readonly Partition[] = ['global', 1, 5, 12];

const PIECES = ['global', 'tenant', 'scope', '*', 'tag', 'all', '1', '5', '12', 'orders', 'report'];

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

	/** A tenant flush stays in its partition; an application-wide flush reaches every one. */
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

	/** A tenant clear empties its partition; an application-wide clear empties everything. */
	clear(partition: Partition): void {
		for (const target of partition === 'global' ? PARTITIONS : [partition]) {
			this.entries(target).clear();
		}
	}
}

const tenant = (id: number): TenantContext => ({ id, slug: `t${id}` });

function within<T>(partition: Partition, work: () => Promise<T>): Promise<T> {
	return partition === 'global' ? work() : Promise.resolve(runWithTenant(tenant(partition), work));
}

async function exercise(store: CacheStore, seed: number, steps: number): Promise<void> {
	const next = random(seed);

	const pick = <T>(values: readonly T[]): T => values[Math.floor(next() * values.length)] as T;

	const base = (): string =>
		Array.from({ length: 1 + Math.floor(next() * 3) }, () => pick(PIECES)).join(':');

	const tenants = PARTITIONS.filter((partition) => partition !== 'global');

	// Each base name also appears spelled as the store's own physical names: another
	// partition's key, the application-wide namespace, a query variant (prefix invalidation),
	// and a leading `2` that would turn tenant 1's partition into tenant 12's.
	const keys = Array.from({ length: 8 }, base).flatMap((name) => [
		name,
		`2${name}`,
		`${name}?page=1`,
		`tenant:${pick(tenants)}:${name}`,
		`global:${name}`,
	]);

	// Tags likewise: another partition's tag, the cross-partition alias, the application-wide
	// tag namespace and a partition's membership tag.
	const tags = Array.from({ length: 4 }, base).flatMap((name) => [
		name,
		`tenant:${pick(tenants)}:tag:${name}`,
		`scope:*:tag:${name}`,
		`global:tag:${name}`,
		`tenant:${pick(tenants)}:all`,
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

			const removed = await within(partition, () => store.invalidateByPrefix(prefix));

			expect({ ...context, op: 'invalidateByPrefix', removed }).toEqual({
				...context,
				op: 'invalidateByPrefix',
				removed: model.invalidateByPrefix(partition, prefix),
			});
		} else if (roll < 0.97) {
			const chosen = [pick(tags)];

			const removed = await within(partition, () => store.flushTags(chosen));

			expect({ ...context, op: 'flushTags', tags: chosen, removed }).toEqual({
				...context,
				op: 'flushTags',
				tags: chosen,
				removed: model.flushTags(partition, chosen),
			});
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
				new ScopedCacheStore(
					new SimpleCacheStore(new SimpleCache(60_000, 10_000)),
					resolveTenantCacheScope,
				),
				seed,
				300,
			);
		});
	}

	for (const seed of SEEDS.slice(0, 2)) {
		(redisUrl ? test : test.skip)(
			`redis store, seed ${seed}`,
			async () => {
				const store = createCacheStore({
					driver: 'redis',
					ttlMs: 60_000,
					maxEntries: 10_000,
					redisUrl,
					namespace: `namespace-isolation-${crypto.randomUUID()}:cache:v4:`,
				});

				try {
					await exercise(store, seed, 150);
				} finally {
					await store.clear();
					await store.close?.();
				}
			},
			30_000,
		);
	}
});
