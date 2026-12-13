interface CacheStore {
	close?(): void | Promise<void>;
	get<T>(key: string): Promise<T | undefined>;
	/**
	 * null is forever; nonpositive TTLs remove the key and fence pending fills. The entry
	 * carries exactly these tags afterwards: tags of an earlier value do not carry over.
	 */
	set<T>(key: string, value: T, ttlMs?: number | null, tags?: string[]): Promise<void>;
	getOrSet<T>(
		key: string,
		loader: (signal?: AbortSignal) => Promise<T>,
		ttlMs?: number | null,
	): Promise<T>;
	/**
	 * Bind tags before loading; publication and invalidation must share ownership. A stored
	 * value is returned only when it carries every requested tag; otherwise the caller loads
	 * and the result replaces the entry. Reads never change an entry's tags.
	 */
	getOrSetTagged<T>(
		key: string,
		loader: (signal?: AbortSignal) => Promise<T>,
		tags: string[],
		ttlMs?: number | null,
	): Promise<T>;
	/** Generation invalidations acknowledge completion rather than count removed entries. */
	flushTags(tags: string[]): Promise<void>;
	invalidate(key: string): Promise<boolean>;
	invalidateByPrefix(prefix: string): Promise<void>;
	clear(): Promise<void>;
	size(): Promise<number>;
}

export type { CacheStore };
