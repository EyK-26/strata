import { notWellFormed } from './entryTags';
import type SimpleCache from './simpleCache';
import type { CacheStore, LockWork, Refresh } from './store';

/** Keys the Redis driver could not encode are refused here too, so drivers fail alike. */
function keyError(key: unknown): RangeError | undefined {
	return typeof key === 'string' ? notWellFormed(key) : undefined;
}

class SimpleCacheStore implements CacheStore {
	constructor(private readonly cache: SimpleCache) {}

	lock<T>(key: string, leaseMs: number, work: LockWork<T>) {
		return this.cache.lock(key, leaseMs, work);
	}
	get<T>(key: string): Promise<T | undefined> {
		const invalid = keyError(key);

		return invalid ? Promise.reject(invalid) : Promise.resolve(this.cache.get<T>(key));
	}

	async set<T>(key: string, value: T, ttlMs?: number | null, tags: string[] = []): Promise<void> {
		const invalid = keyError(key);

		if (invalid) {
			throw invalid;
		}

		this.cache.set(key, value, ttlMs, tags);
	}

	getOrSet<T>(key: string, loader: () => Promise<T>, ttlMs?: number | null): Promise<T> {
		const invalid = keyError(key);

		return invalid ? Promise.reject(invalid) : this.cache.getOrSet(key, loader, ttlMs);
	}

	getOrSetTagged<T>(
		key: string,
		loader: () => Promise<T>,
		tags: string[],
		ttlMs?: number | null,
		refresh?: Refresh<T>,
	): Promise<T> {
		const invalid = keyError(key);

		return invalid
			? Promise.reject(invalid)
			: this.cache.getOrSetTagged(key, loader, tags, ttlMs, refresh);
	}

	async flushTags(tags: string[]): Promise<void> {
		this.cache.flushTags(tags);
	}

	invalidate(key: string): Promise<boolean> {
		const invalid = keyError(key);

		return invalid ? Promise.reject(invalid) : Promise.resolve(this.cache.invalidate(key));
	}

	invalidateByPrefix(prefix: string): Promise<void> {
		const invalid = keyError(prefix);

		return invalid
			? Promise.reject(invalid)
			: Promise.resolve(this.cache.invalidateByPrefix(prefix));
	}

	clear(): Promise<void> {
		this.cache.clear();

		return Promise.resolve();
	}

	size(): Promise<number> {
		return Promise.resolve(this.cache.size());
	}
}

export { SimpleCacheStore };
export default SimpleCacheStore;
