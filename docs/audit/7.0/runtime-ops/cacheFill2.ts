// Proof: concurrent distinct misses are capped cluster-wide at maxEntries (default 100);
// the rest poll Redis every 25ms. 300 misses with a 200ms loader take 3 waves.
import { cacheStoreOptionsFromEnvironment } from '/home/user/strata/src/bootstrap/cacheStoreOptions.ts';
import { createCacheStore } from '/home/user/strata/src/core/cache/createCacheStore.ts';
import { CacheRepository } from '/home/user/strata/src/core/cache/repository.ts';
const cache = new CacheRepository(createCacheStore(cacheStoreOptionsFromEnvironment({
	CACHE_DRIVER: 'redis', REDIS_URL: 'redis://localhost:6379', APP_KEY_PREFIX: 'strata:audit:runtime-ops', TENANCY_DRIVER: 'none',
})));
await cache.flush();
let concurrent = 0, peak = 0;
const started = performance.now();
await Promise.all(Array.from({ length: 300 }, (_, i) => cache.remember(`report:${i}`, async () => {
	peak = Math.max(peak, ++concurrent); await Bun.sleep(200); concurrent--; return i;
})));
console.log(`300 distinct misses, 200ms loader: wall=${(performance.now() - started).toFixed(0)}ms peakConcurrentLoaders=${peak} cachedAfter=${await cache.size()}`);
await cache.flush(); await cache.close();
