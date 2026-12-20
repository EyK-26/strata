import {
	BoundedThrottleStore,
	type MemoryThrottleStats,
	memoryThrottleStorageBounds,
	type MemoryThrottleStorageOptions,
} from '../runtime/boundedThrottleStore';

import type { Middleware } from './middleware';
import {
	admissionMiddleware,
	assertThrottlePolicy,
	createThrottleAdmission,
	type ThrottleAttempt,
	type ThrottlePolicy,
	type ThrottleStore,
} from './throttleMiddleware';

interface MemoryThrottleStoreOptions extends MemoryThrottleStorageOptions {
	/**
	 * For attempts that allow overflow: once `maxBuckets` identities of a scope are live,
	 * later identities share one overflow bucket per limit, sized for this many identities.
	 * Live buckets are never evicted: evicting one would reset a client's lockout.
	 */
	overflowIdentities?: number;
	/** Per-store monotonic clock, useful for deterministic window testing. */
	now?: () => number;
}

interface MemoryThrottleOptions extends MemoryThrottleStoreOptions, ThrottlePolicy {}

type MemoryThrottleStore = ThrottleStore & { stats(): MemoryThrottleStats };

type DisposableMemoryThrottle = Middleware & { dispose(): void; stats(): MemoryThrottleStats };

/** Distinct limits sharing the overflow of one partition; past this the store refuses. */
const MAX_OVERFLOW_LIMITS = 1024;

/** Distinct scope and window pairs; they come from code, so more means a misuse. */
const MAX_PARTITIONS = 64;

function assertOverflowIdentities(value: number): number {
	if (!Number.isSafeInteger(value) || value < 1 || value > 1_000_000) {
		throw new Error('Invalid memory throttle overflow size.');
	}

	return value;
}

/** Validates options without building a store, so a misconfiguration fails at boot. */
function assertMemoryThrottleStoreOptions(options: MemoryThrottleStoreOptions = {}): void {
	if (options.now !== undefined && typeof options.now !== 'function') {
		throw new TypeError('Memory throttle clock must be a function.');
	}

	memoryThrottleStorageBounds(options);
	assertOverflowIdentities(options.overflowIdentities ?? 100);
}

/**
 * A process-local store for one application. Each scope (throttle family) and window length
 * keeps its own bounded buckets: a flood in one family never fills another's, and insertion
 * order still orders expiry, so pruning stays O(1) per attempt.
 */
function createMemoryThrottleStore(options: MemoryThrottleStoreOptions = {}): MemoryThrottleStore {
	assertMemoryThrottleStoreOptions(options);
	const bounds = memoryThrottleStorageBounds(options);

	const overflowIdentities = assertOverflowIdentities(options.overflowIdentities ?? 100);

	const now = options.now ?? (() => performance.now());

	type Partition = {
		readonly buckets: BoundedThrottleStore;
		readonly overflow: BoundedThrottleStore;
	};

	const partitions = new Map<string, Partition>();

	let disposed = false;

	let pruned = 0;

	// Avoid serializing a scope/window pair again on every hit. No client,
	// tenant or credential data belongs to this partition lookup.
	let recent: { scope: string; decayMs: number; partition: Partition } | undefined;

	const partitionFor = (scope: string, decaySeconds: number) => {
		const decayMs = decaySeconds * 1000;

		if (recent && recent.scope === scope && recent.decayMs === decayMs) {
			return recent.partition;
		}

		const id = JSON.stringify([scope, decayMs]);

		let partition = partitions.get(id);

		if (!partition) {
			if (partitions.size >= MAX_PARTITIONS) {
				return undefined;
			}

			partition = {
				buckets: new BoundedThrottleStore(decayMs, bounds, now),
				overflow: new BoundedThrottleStore(
					decayMs,
					{ maxBuckets: MAX_OVERFLOW_LIMITS, pruneBatchSize: bounds.pruneBatchSize },
					now,
				),
			};
			partitions.set(id, partition);
		}

		recent = { scope, decayMs, partition };

		return partition;
	};

	return Object.freeze({
		async reserve(key: string, { scope, maxAttempts, decaySeconds }: ThrottleAttempt) {
			const reservation = !disposed
				? partitionFor(scope, decaySeconds)?.buckets.reserve(key, maxAttempts)
				: undefined;

			return reservation ?? ('unavailable' as const);
		},
		async attempt(key: string, { scope, maxAttempts, decaySeconds, overflow }: ThrottleAttempt) {
			if (disposed) {
				return 'unavailable' as const;
			}

			const partition = partitionFor(scope, decaySeconds);

			if (!partition) {
				return 'unavailable' as const;
			}

			const attempts = partition.buckets.consume(key);

			pruned = partition.buckets.stats().prunedOnLastConsume;

			if (attempts !== null) {
				return attempts > maxAttempts ? ('limited' as const) : ('allowed' as const);
			}

			if (!overflow) {
				return 'unavailable' as const;
			}

			const shared = partition.overflow.consume(String(maxAttempts));

			if (shared === null) {
				return 'unavailable' as const;
			}

			return shared > maxAttempts * overflowIdentities
				? ('limited' as const)
				: ('allowed' as const);
		},
		dispose() {
			disposed = true;
			recent = undefined;
			partitions.clear();
		},
		stats(): MemoryThrottleStats {
			let retainedBuckets = 0;

			for (const partition of partitions.values()) {
				retainedBuckets += partition.buckets.stats().retainedBuckets;
			}

			return { retainedBuckets, prunedOnLastConsume: pruned, disposed };
		},
	});
}

/** A throttle over its own memory store; `stats()` reports that store. */
function createMemoryThrottleMiddleware(options: MemoryThrottleOptions): DisposableMemoryThrottle {
	assertThrottlePolicy(options);

	const store = createMemoryThrottleStore(options);

	const throttle = admissionMiddleware(
		createThrottleAdmission(store, options, 'memory-throttle'),
		() => store.dispose(),
	);

	return Object.assign(throttle, { stats: () => store.stats() });
}

export type {
	DisposableMemoryThrottle,
	MemoryThrottleOptions,
	MemoryThrottleStats,
	MemoryThrottleStorageOptions,
	MemoryThrottleStore,
	MemoryThrottleStoreOptions,
};
export {
	assertMemoryThrottleStoreOptions,
	createMemoryThrottleMiddleware,
	createMemoryThrottleStore,
};
