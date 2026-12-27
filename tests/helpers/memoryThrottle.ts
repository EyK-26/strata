import {
	createMemoryThrottleStore,
	type MemoryThrottleStats,
	type MemoryThrottleStoreOptions,
} from '#core/http/memoryThrottleMiddleware';
import {
	assertThrottlePolicy,
	createThrottleAdmission,
	type ThrottlePolicy,
} from '#core/http/throttleMiddleware';

import { admissionMiddleware, type DisposableThrottle } from './throttleMiddleware';

/** A throttle over its own memory store; `stats()` reports that store. */
export function createMemoryThrottleMiddleware(
	options: MemoryThrottleStoreOptions & ThrottlePolicy,
): DisposableThrottle & { stats(): MemoryThrottleStats } {
	assertThrottlePolicy(options);

	const store = createMemoryThrottleStore(options);

	const throttle = admissionMiddleware(
		(closed) =>
			createThrottleAdmission(store, { keyPrefix: 'memory-throttle', ...options }, closed),
		() => store.dispose(),
	);

	return Object.assign(throttle, { stats: () => store.stats() });
}
