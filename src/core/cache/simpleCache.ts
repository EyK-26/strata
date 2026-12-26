import { assertStorable } from '../runtime/storedValues';

import { CACHE_ENTRY_MAX_TAGS, carriesTags, entryTags, invalidationTags } from './entryTags';
import { resolveCacheTtl } from './expiration';
import { withCacheLock } from './lock';
import type { LockWork, Refresh } from './store';

type CacheEntry<T> = {
	value: T;
	expiresAt: number;
	lastAccessedAt: number;
	/** The tags of the write that stored this value. A later write replaces them. */
	readonly tags: ReadonlySet<string>;
};

/** A load shared by concurrent callers; it publishes with the union of their tags. */
type Fill = {
	readonly promise: Promise<unknown>;
	readonly tags: Set<string>;
	readonly epoch: bigint;
};

function validateSimpleCacheOptions(ttlMs: number | null, maxEntries: number): void {
	resolveCacheTtl(ttlMs, ttlMs);

	if (!Number.isInteger(maxEntries) || maxEntries < 1) {
		throw new RangeError('maxEntries must be a positive integer.');
	}
}

class SimpleCache {
	private readonly locks = new Map<string, { token: string; expires: number }>();
	lock<T>(key: string, leaseMs: number, work: LockWork<T>) {
		return withCacheLock(
			async (action, name, token, ms) => {
				const now = performance.now();

				const record = this.locks.get(name);

				const active = record && record.expires > now;

				if (
					action === 'claim'
						? active
						: !record || record.token !== token || (action === 'renew' && !active)
				) {
					return false;
				}

				if (action === 'release') {
					this.locks.delete(name);

					return Boolean(active);
				} else {
					this.locks.set(name, { token, expires: now + ms });
				}

				return true;
			},
			key,
			leaseMs,
			work,
		);
	}
	private readonly cache = new Map<string, CacheEntry<unknown>>();
	private readonly inflight = new Map<string, Fill>();
	private invalidationEpoch = 0n;
	/** Only retained while a fill could predate a newly requested tag's invalidation. */
	private readonly tagInvalidations = new Map<string, bigint>();
	/** Tag to the keys whose entry or fill carries it. */
	private readonly tagIndex = new Map<string, Set<string>>();
	/** Key to the tags it is indexed under: its entry's tags and its fill's. */
	private readonly indexedTags = new Map<string, Set<string>>();

	constructor(
		private readonly ttlMs: number | null = 3_600_000,
		private readonly maxEntries: number = 100,
	) {
		validateSimpleCacheOptions(ttlMs, maxEntries);
	}

	get<T>(key: string): T | undefined {
		return this.getFreshEntry<T>(key)?.value;
	}

	/** Stores the value with exactly these tags; tags of an earlier value do not carry over. */
	set<T>(key: string, value: T, ttlMs?: number | null, tags: string[] = []): void {
		this.write(key, value, ttlMs, entryTags(tags));
	}

	async getOrSet<T>(key: string, loader: () => Promise<T>, ttlMs?: number | null): Promise<T> {
		return this.getOrSetTagged(key, loader, [], ttlMs);
	}

	/**
	 * Returns the stored value only when it carries every requested tag, so flushing any
	 * of them evicts what this caller received. Otherwise the caller loads (or joins a
	 * load) and the result replaces the entry. Reads never change an entry's tags.
	 */
	async getOrSetTagged<T>(
		key: string,
		loader: () => Promise<T>,
		tags: string[],
		ttlMs?: number | null,
		refresh?: Refresh<T>,
	): Promise<T> {
		resolveCacheTtl(ttlMs, this.ttlMs);
		const requested = entryTags(tags);

		this.pruneExpired();

		const cachedEntry = this.getFreshEntry<T>(key);

		const hit = cachedEntry && carriesTags(cachedEntry.tags, requested);

		if (
			hit &&
			(!refresh ||
				cachedEntry.tags.size !== requested.length ||
				cachedEntry.expiresAt - Date.now() > refresh.staleMs ||
				this.inflight.has(key))
		) {
			return cachedEntry.value;
		}

		const fill = this.inflight.get(key);

		if (fill && !requested.some((tag) => (this.tagInvalidations.get(tag) ?? 0n) > fill.epoch)) {
			if (new Set([...fill.tags, ...requested]).size > CACHE_ENTRY_MAX_TAGS) {
				// Joining would give the shared result more tags than an entry may hold.
				// This caller loads for itself and publishes nothing.
				return loader();
			}

			for (const tag of requested) {
				fill.tags.add(tag);
			}

			this.reindex(key);

			return fill.promise as Promise<T>;
		}

		const fillTags = new Set(requested);

		const promise: Promise<T> = Promise.resolve()
			.then(loader)
			.then((value) => {
				if (this.inflight.get(key)?.promise === promise) {
					this.write(key, value, ttlMs, [...fillTags]);
				}

				return value;
			})
			.finally(() => {
				if (this.inflight.get(key)?.promise === promise) {
					this.inflight.delete(key);
					this.reindex(key);
				}
			});

		this.inflight.set(key, { promise, tags: fillTags, epoch: this.invalidationEpoch });
		this.reindex(key);

		if (hit && refresh) {
			refresh.schedule(promise);

			return cachedEntry.value;
		}

		return promise;
	}

	/** Removes entries, and fences fills, that carry any of these tags. */
	flushTags(tags: string[]): void {
		const flushed = new Set(invalidationTags(tags));

		this.invalidationEpoch++;

		if (this.inflight.size > 0) {
			for (const tag of flushed) {
				this.tagInvalidations.set(tag, this.invalidationEpoch);
			}

			// A stalled loader must not retain an unbounded history of unrelated flushes.
			if (this.tagInvalidations.size > this.maxEntries * CACHE_ENTRY_MAX_TAGS) {
				const pending = [...this.inflight.keys()];

				this.inflight.clear();
				this.tagInvalidations.clear();
				for (const key of pending) {
					this.reindex(key);
				}
			}
		}

		const keys = new Set<string>();

		for (const tag of flushed) {
			for (const key of this.tagIndex.get(tag) ?? []) {
				keys.add(key);
			}
		}

		const carriesFlushed = (stored: ReadonlySet<string>) =>
			[...stored].some((tag) => flushed.has(tag));

		for (const key of keys) {
			const entry = this.cache.get(key);

			if (entry && carriesFlushed(entry.tags)) {
				this.cache.delete(key);
			}

			const fill = this.inflight.get(key);

			if (fill && carriesFlushed(fill.tags)) {
				this.inflight.delete(key);
			}

			this.reindex(key);
		}
	}

	invalidate(key: string): boolean {
		const removed = this.cache.delete(key);

		this.inflight.delete(key);
		this.reindex(key);

		return removed;
	}

	invalidateByPrefix(prefix: string): void {
		for (const key of new Set([...this.cache.keys(), ...this.inflight.keys()])) {
			if (key === prefix || key.startsWith(`${prefix}?`)) {
				this.invalidate(key);
			}
		}
	}

	clear(): void {
		this.cache.clear();
		this.inflight.clear();
		this.tagIndex.clear();
		this.indexedTags.clear();
		this.tagInvalidations.clear();
	}

	size(): number {
		this.pruneExpired();

		return this.cache.size;
	}

	/** A nonpositive TTL removes the key and fences its fill; an explicit write owns the key. */
	private write(
		key: string,
		value: unknown,
		ttlMs: number | null | undefined,
		tags: string[],
	): void {
		const resolvedTtlMs = resolveCacheTtl(ttlMs, this.ttlMs);

		if (resolvedTtlMs !== null && resolvedTtlMs <= 0) {
			this.invalidate(key);

			return;
		}

		assertStorable(value, 'the cache');

		// An older loader may still return its value to its own caller, but not publish it.
		this.inflight.delete(key);

		const now = Date.now();

		this.cache.set(key, {
			value,
			expiresAt: resolvedTtlMs === null ? Infinity : now + resolvedTtlMs,
			lastAccessedAt: now,
			tags: new Set(tags),
		});
		this.reindex(key);
		this.evictOverflow();
	}

	/** Expiry and capacity drop the stored value only; a fill in progress still publishes. */
	private evict(key: string): void {
		this.cache.delete(key);
		this.reindex(key);
	}

	/** Brings the tag index in line with the key's current entry and fill. */
	private reindex(key: string): void {
		if (this.inflight.size === 0) {
			this.tagInvalidations.clear();
		}

		const current = new Set([
			...(this.cache.get(key)?.tags ?? []),
			...(this.inflight.get(key)?.tags ?? []),
		]);

		const previous = this.indexedTags.get(key) ?? new Set<string>();

		for (const tag of previous) {
			const keys = this.tagIndex.get(tag);

			if (!current.has(tag) && keys) {
				keys.delete(key);

				if (keys.size === 0) {
					this.tagIndex.delete(tag);
				}
			}
		}

		for (const tag of current) {
			const keys = this.tagIndex.get(tag) ?? new Set<string>();

			keys.add(key);
			this.tagIndex.set(tag, keys);
		}

		if (current.size === 0) {
			this.indexedTags.delete(key);
		} else {
			this.indexedTags.set(key, current);
		}
	}

	private getFreshEntry<T>(key: string): CacheEntry<T> | undefined {
		const entry = this.cache.get(key) as CacheEntry<T> | undefined;

		if (!entry) {
			return undefined;
		}

		if (entry.expiresAt <= Date.now()) {
			this.evict(key);

			return undefined;
		}

		entry.lastAccessedAt = Date.now();

		return entry;
	}

	private pruneExpired(): void {
		const now = Date.now();

		for (const [key, entry] of this.cache.entries()) {
			if (entry.expiresAt <= now) {
				this.evict(key);
			}
		}
	}

	private evictOverflow(): void {
		while (this.cache.size > this.maxEntries) {
			// The cache is over capacity, so it has at least one entry to evict.
			const [oldestKey] = [...this.cache.entries()].reduce((oldest, candidate) =>
				candidate[1].lastAccessedAt < oldest[1].lastAccessedAt ? candidate : oldest,
			);

			this.evict(oldestKey);
		}
	}
}

export { SimpleCache, validateSimpleCacheOptions };
export default SimpleCache;
