import type { CacheStore, LockWork } from './store';
import TaggedCache from './taggedCache';

/** Keys under this prefix hold what the framework stores for routes. */
const RESERVED_KEY_PREFIX = 'strata:route:';

class CacheRepository {
	constructor(
		private readonly store: CacheStore,
		private readonly framework = false,
	) {}

	/** The same entries, with the framework's reserved keys writable. */
	frameworkEntries(): CacheRepository {
		return new CacheRepository(this.store, true);
	}

	private assertWritable(key: string): void {
		if (!this.framework && typeof key === 'string' && key.startsWith(RESERVED_KEY_PREFIX)) {
			throw new RangeError(`Cache keys starting "${RESERVED_KEY_PREFIX}" are reserved.`);
		}
	}

	async lock<T>(key: string, leaseMs: number, work: LockWork<T>) {
		this.assertWritable(key);

		return this.store.lock(key, leaseMs, work);
	}

	async flexible<T>(
		key: string,
		[freshMs, expiresMs]: readonly [number, number],
		loader: (signal?: AbortSignal) => Promise<T>,
	) {
		if (
			!Number.isSafeInteger(freshMs) ||
			freshMs < 0 ||
			!Number.isSafeInteger(expiresMs) ||
			expiresMs <= freshMs
		) {
			throw new RangeError('Expected 0 <= freshMs < expiresMs.');
		}

		this.assertWritable(key);
		let refresh: Promise<T> | undefined;

		const value = await this.store.getOrSetTagged(key, loader, [], expiresMs, {
			staleMs: expiresMs - freshMs,
			schedule(pending) {
				refresh = pending;
				void pending.catch(() => {});
			},
		});

		return { value, refresh };
	}
	async close(): Promise<void> {
		await this.store.close?.();
	}

	async get<T>(key: string): Promise<T | undefined> {
		return this.store.get<T>(key);
	}

	async put<T>(key: string, value: T, ttlMs?: number): Promise<void> {
		this.assertWritable(key);
		await this.store.set(key, value, ttlMs);
	}

	async forever<T>(key: string, value: T): Promise<void> {
		this.assertWritable(key);
		await this.store.set(key, value, null);
	}

	async remember<T>(
		key: string,
		callback: (signal?: AbortSignal) => Promise<T>,
		ttlMs?: number,
	): Promise<T> {
		this.assertWritable(key);

		return this.store.getOrSet(key, callback, ttlMs);
	}

	async forget(key: string): Promise<boolean> {
		return this.store.invalidate(key);
	}

	async flush(): Promise<void> {
		await this.store.clear();
	}

	tags(...names: string[]): TaggedCache {
		return new TaggedCache(this.store, names, (key) => this.assertWritable(key));
	}

	async getOrSet<T>(
		key: string,
		loader: (signal?: AbortSignal) => Promise<T>,
		ttlMs?: number,
	): Promise<T> {
		return this.remember(key, loader, ttlMs);
	}

	async invalidate(key: string): Promise<boolean> {
		return this.forget(key);
	}

	async invalidateByPrefix(prefix: string): Promise<void> {
		return this.store.invalidateByPrefix(prefix);
	}

	async clear(): Promise<void> {
		await this.flush();
	}

	async size(): Promise<number> {
		return this.store.size();
	}
}

export { CacheRepository };
export default CacheRepository;
