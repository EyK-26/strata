import {
	createMemoryThrottleStore,
	type DisposableMemoryThrottle,
	type MemoryThrottleOptions,
} from '#core/http/memoryThrottleMiddleware';
import {
	admissionMiddleware,
	assertThrottlePolicy,
	createThrottleAdmission,
} from '#core/http/throttleMiddleware';

/** A throttle over its own memory store; `stats()` reports that store. */
export function createMemoryThrottleMiddleware(
	options: MemoryThrottleOptions,
): DisposableMemoryThrottle {
	assertThrottlePolicy(options);

	const store = createMemoryThrottleStore(options);

	const throttle = admissionMiddleware(
		createThrottleAdmission(store, options, 'memory-throttle'),
		() => store.dispose(),
	);

	return Object.assign(throttle, { stats: () => store.stats() });
}
