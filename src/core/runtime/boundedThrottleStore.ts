interface MemoryThrottleStorageOptions {
	/** Maximum live identities retained per window length; later identities share an overflow bucket. */
	maxBuckets?: number;
	/** Maximum expired entries removed on each attempt. */
	pruneBatchSize?: number;
}

/** Validated storage bounds; throws before any request is counted. */
function memoryThrottleStorageBounds(options: MemoryThrottleStorageOptions = {}): {
	readonly maxBuckets: number;
	readonly pruneBatchSize: number;
} {
	const maxBuckets = options.maxBuckets ?? 10_000;

	const pruneBatchSize = options.pruneBatchSize ?? 32;

	if (
		!Number.isSafeInteger(maxBuckets) ||
		maxBuckets < 1 ||
		maxBuckets > 1_000_000 ||
		!Number.isSafeInteger(pruneBatchSize) ||
		pruneBatchSize < 1 ||
		pruneBatchSize > 1024
	) {
		throw new Error('Invalid memory throttle storage bounds.');
	}

	return { maxBuckets, pruneBatchSize };
}

interface MemoryThrottleStats {
	readonly retainedBuckets: number;
	readonly prunedOnLastConsume: number;
	readonly disposed: boolean;
}

/** Fixed-window insertion order also orders expiry; hits never refresh a window. */
class BoundedThrottleStore {
	private readonly buckets = new Map<string, { count: number; resetAt: number }>();
	private readonly maxBuckets: number;
	private readonly pruneBatchSize: number;
	private disposed = false;
	private pruned = 0;

	constructor(
		private readonly decayMs: number,
		options: MemoryThrottleStorageOptions = {},
		private readonly now: () => number = () => performance.now(),
	) {
		if (!Number.isFinite(decayMs) || decayMs < 0 || decayMs > 2_147_483_647) {
			throw new Error('Invalid memory throttle window.');
		}

		({ maxBuckets: this.maxBuckets, pruneBatchSize: this.pruneBatchSize } =
			memoryThrottleStorageBounds(options));
	}

	/** null means closed or saturated: callers must fail closed, never evict live buckets. */
	consume(key: string): number | null {
		return this.bucket(key)?.count ?? null;
	}

	reserve(key: string, limit: number): ((attempts?: number) => void) | 'limited' | null {
		const bucket = this.bucket(key);

		if (!bucket) {
			return null;
		}

		if (bucket.count > limit) {
			bucket.count--;

			return 'limited';
		}

		let refunded = false;

		return (attempts = 1) => {
			if (!refunded && this.buckets.get(key) === bucket) {
				refunded = true;
				bucket.count = Math.max(0, bucket.count - attempts);
			}
		};
	}

	private bucket(key: string): { count: number; resetAt: number } | null {
		this.pruned = 0;

		if (this.disposed) {
			return null;
		}

		const now = this.now();

		const entries = this.buckets.entries();

		for (let i = 0; i < this.pruneBatchSize; i++) {
			const oldest = entries.next().value;

			if (!oldest || oldest[1].resetAt > now) {
				break;
			}

			this.buckets.delete(oldest[0]);
			this.pruned++;
		}

		const existing = this.buckets.get(key);

		if (existing && existing.resetAt > now) {
			existing.count = Math.min(Number.MAX_SAFE_INTEGER, existing.count + 1);

			return existing;
		}

		this.buckets.delete(key);

		if (this.buckets.size >= this.maxBuckets) {
			return null;
		}

		const bucket = { count: 1, resetAt: now + this.decayMs };

		this.buckets.set(key, bucket);

		return bucket;
	}

	clear(): void {
		this.buckets.clear();
	}
	dispose(): void {
		this.disposed = true;
		this.clear();
	}
	stats(): MemoryThrottleStats {
		return {
			retainedBuckets: this.buckets.size,
			prunedOnLastConsume: this.pruned,
			disposed: this.disposed,
		};
	}
}

export type { MemoryThrottleStats, MemoryThrottleStorageOptions };
export { BoundedThrottleStore, memoryThrottleStorageBounds };
