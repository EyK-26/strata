import {
	createLoginAdmission,
	type LoginThrottleOptions,
} from '#core/http/loginThrottleMiddleware';
import {
	createMemoryThrottleStore,
	type DisposableMemoryThrottle,
} from '#core/http/memoryThrottleMiddleware';
import { createRedisThrottleStore } from '#core/http/redisThrottleStore';
import {
	admissionMiddleware,
	assertThrottlePolicy,
	type DisposableThrottle,
} from '#core/http/throttleMiddleware';

export { resolveLoginEmail } from '#core/http/loginThrottleMiddleware';
function createMemoryLoginThrottleMiddleware(
	options: LoginThrottleOptions,
): DisposableMemoryThrottle {
	assertThrottlePolicy(options);

	const store = createMemoryThrottleStore(options);

	const throttle = admissionMiddleware(createLoginAdmission(store, options), () => store.dispose());

	return Object.assign(throttle, { stats: () => store.stats() });
}

/** Over the shared `store` when given; otherwise over a Redis or memory store it owns. */
function createLoginThrottleMiddleware(options: LoginThrottleOptions): DisposableThrottle {
	if (options.store) {
		return admissionMiddleware(createLoginAdmission(options.store, options), () => undefined);
	}

	const redisUrl = options.redisUrl?.trim() ?? '';

	if (!redisUrl) {
		return createMemoryLoginThrottleMiddleware(options);
	}

	assertThrottlePolicy(options);

	const store = createRedisThrottleStore({ ...options, redisUrl });

	return admissionMiddleware(createLoginAdmission(store, options), () => store.dispose());
}

export { createLoginThrottleMiddleware, createMemoryLoginThrottleMiddleware };
