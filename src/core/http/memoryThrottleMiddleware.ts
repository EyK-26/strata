import { testState } from '#strata-test-state';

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
	type ThrottlePolicy,
	type ThrottleStore,
} from './throttleMiddleware';

interface MemoryThrottleStoreOptions extends MemoryThrottleStorageOptions {
	/**
	 * Once `maxBuckets` identities are live, later identities share one overflow bucket per
	 * limit, sized for this many identities. Live buckets are never evicted: evicting one
	 * would reset a client's lockout.
	 */
	overflowIdentities?: number;
}

interface MemoryThrottleOptions extends MemoryThrottleStoreOptions, ThrottlePolicy {}

type MemoryThrottleStore = ThrottleStore & { stats(): MemoryThrottleStats };

type DisposableMemoryThrottle = Middleware & { dispose(): void; stats(): MemoryThrottleStats };

/** Distinct limits sharing the overflow of one window; past this the store refuses. */
const MAX_OVERFLOW_LIMITS = 1024;

/** Test resets of either throttle family clear every memory store. */
function testGeneration(): number {
	return testState.throttleGeneration + testState.loginThrottleGeneration;
}

/**
 * A process-local store for one application. Each window length keeps its own bounded
 * buckets, so insertion order still orders expiry and pruning stays O(1) per attempt.
 */
function createMemoryThrottleStore(options: MemoryThrottleStoreOptions = {}): MemoryThrottleStore {
	const bounds = memoryThrottleStorageBounds(options);

	const overflowIdentities = options.overflowIdentities ?? 100;

	if (
		!Number.isSafeInteger(overflowIdentities) ||
		overflowIdentities < 1 ||
		overflowIdentities > 1_000_000
	) {
		throw new Error('Invalid memory throttle overflow size.');
	}

	const windows = new Map<
		number,
		{ readonly buckets: BoundedThrottleStore; readonly overflow: BoundedThrottleStore }
	>();

	let generation = testGeneration();

	let disposed = false;

	let pruned = 0;

	const windowFor = (decaySeconds: number) => {
		const decayMs = decaySeconds * 1000;

		let window = windows.get(decayMs);

		if (!window) {
			window = {
				buckets: new BoundedThrottleStore(decayMs, bounds),
				overflow: new BoundedThrottleStore(decayMs, {
					maxBuckets: MAX_OVERFLOW_LIMITS,
					pruneBatchSize: bounds.pruneBatchSize,
				}),
			};
			windows.set(decayMs, window);
		}

		return window;
	};

	return Object.freeze({
		async attempt(key: string, maxAttempts: number, decaySeconds: number) {
			if (disposed) {
				return 'unavailable' as const;
			}

			if (generation !== testGeneration()) {
				windows.clear();
				generation = testGeneration();
			}

			const window = windowFor(decaySeconds);

			const attempts = window.buckets.consume(key);

			pruned = window.buckets.stats().prunedOnLastConsume;

			if (attempts !== null) {
				return attempts > maxAttempts ? ('limited' as const) : ('allowed' as const);
			}

			const shared = window.overflow.consume(String(maxAttempts));

			if (shared === null) {
				return 'unavailable' as const;
			}

			return shared > maxAttempts * overflowIdentities
				? ('limited' as const)
				: ('allowed' as const);
		},
		dispose() {
			disposed = true;
			windows.clear();
		},
		stats(): MemoryThrottleStats {
			let retainedBuckets = 0;

			for (const window of windows.values()) {
				retainedBuckets += window.buckets.stats().retainedBuckets;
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
export { createMemoryThrottleMiddleware, createMemoryThrottleStore };
