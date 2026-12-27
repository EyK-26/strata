import type { Middleware } from '#core/http/middleware';
import {
	createRedisThrottleStore,
	type RedisThrottleStoreOptions,
} from '#core/http/redisThrottleStore';
import {
	assertThrottlePolicy,
	createThrottleAdmission,
	type ThrottleAdmission,
	type ThrottlePolicy,
	type ThrottleStore,
} from '#core/http/throttleMiddleware';

export type DisposableThrottle = Middleware & { dispose(): void };

/** An admission in front of a handler; `release` frees what was opened for it. */
export function admissionMiddleware(
	admission: (closed: () => boolean) => ThrottleAdmission,
	release: () => void,
): DisposableThrottle {
	let disposed = false;

	const admit = admission(() => disposed);

	const middleware: Middleware = async (request, next) => (await admit(request)) ?? (await next());

	return Object.assign(middleware, {
		dispose() {
			disposed = true;
			release();
		},
	});
}

/** One limit over a shared store (left open) or over a Redis store of the test's own. */
export function createThrottleMiddleware(
	options: ThrottlePolicy & ({ store: ThrottleStore } | RedisThrottleStoreOptions),
): DisposableThrottle {
	assertThrottlePolicy(options);

	const store = 'store' in options ? options.store : createRedisThrottleStore(options);

	const admission = (closed: () => boolean) => createThrottleAdmission(store, options, closed);

	return admissionMiddleware(admission, () => {
		if (!('store' in options)) {
			store.dispose();
		}
	});
}
