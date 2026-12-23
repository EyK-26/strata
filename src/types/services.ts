import type { LockResult, LockWork } from '../core/cache/store';

interface CacheLike {
	lock<T>(key: string, leaseMs: number, work: LockWork<T>): Promise<LockResult<T>>;
	flexible<T>(
		key: string,
		window: readonly [number, number],
		loader: (signal?: AbortSignal) => Promise<T>,
	): Promise<{ value: T; refresh?: Promise<T> }>;
	put<T>(key: string, value: T, ttlMs?: number): Promise<void>;
	forever<T>(key: string, value: T): Promise<void>;
	get<T>(key: string): Promise<T | undefined>;
	remember<T>(
		key: string,
		callback: (signal?: AbortSignal) => Promise<T>,
		ttlMs?: number,
	): Promise<T>;
	forget(key: string): Promise<boolean>;
	flush(): Promise<void>;
	tags(...names: string[]): {
		put<T>(key: string, value: T, ttlMs?: number): Promise<void>;
		forever<T>(key: string, value: T): Promise<void>;
		remember<T>(
			key: string,
			callback: (signal?: AbortSignal) => Promise<T>,
			ttlMs?: number,
		): Promise<T>;
		flush(): Promise<void>;
	};
	getOrSet<T>(
		key: string,
		loader: (signal?: AbortSignal) => Promise<T>,
		ttlMs?: number,
	): Promise<T>;
	invalidate(key: string): Promise<boolean>;
	invalidateByPrefix(prefix: string): Promise<void>;
	clear(): Promise<void>;
	size(): Promise<number>;
}

/** Read-through consumers need no invalidation or backend lifecycle authority. */
type CacheReader = Pick<CacheLike, 'get' | 'remember'>;

type CacheWriter = Pick<CacheLike, 'put' | 'forever' | 'forget'>;

export type { CacheLike, CacheReader, CacheWriter };
