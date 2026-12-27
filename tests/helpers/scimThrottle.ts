import {
	createRedisThrottleStore,
	type RedisThrottleStoreOptions,
} from '#core/http/redisThrottleStore';
import {
	createScimThrottleMiddleware,
	type ScimThrottleOptions,
} from '#core/http/scimThrottleMiddleware';

/** The SCIM throttle over a Redis store of the test's own, which `dispose` closes. */
export function scimOverRedis(
	options: Omit<ScimThrottleOptions, 'store' | 'closed'> & RedisThrottleStoreOptions,
) {
	const store = createRedisThrottleStore(options);

	let disposed = false;

	const middleware = createScimThrottleMiddleware({ ...options, store, closed: () => disposed });

	return Object.assign(middleware, {
		dispose() {
			disposed = true;
			store.dispose();
		},
	});
}
