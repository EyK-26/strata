// Proof: with the default CACHE_MAX_ENTRIES (100) the Redis cache rejects the 101st
// concurrent miss in a process with an error instead of loading, and caps the whole
// cluster at 100 concurrent fills. Uses namespace strata:audit:runtime-ops: only.
import { cacheStoreOptionsFromEnvironment } from '/home/user/strata/src/bootstrap/cacheStoreOptions.ts';
import { createCacheStore } from '/home/user/strata/src/core/cache/createCacheStore.ts';
import { CacheRepository } from '/home/user/strata/src/core/cache/repository.ts';

const options = cacheStoreOptionsFromEnvironment({
	CACHE_DRIVER: 'redis',
	REDIS_URL: 'redis://localhost:6379',
	APP_KEY_PREFIX: 'strata:audit:runtime-ops',
	TENANCY_DRIVER: 'none',
});
console.log('effective maxEntries', options.maxEntries, 'namespace', options.namespace);
const cache = new CacheRepository(createCacheStore(options));
await cache.flush();
const results = await Promise.allSettled(
	Array.from({ length: 150 }, (_, i) =>
		cache.remember(`report:${i}`, async () => {
			await Bun.sleep(200);
			return i;
		}),
	),
);
const rejected = results.filter((r) => r.status === 'rejected') as PromiseRejectedResult[];
console.log('fulfilled', results.length - rejected.length, 'rejected', rejected.length, 'first error:', String(rejected[0]?.reason));
console.log('size after', await cache.size());
await cache.flush();
await cache.close();
