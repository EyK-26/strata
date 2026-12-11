// OPS-04: default Redis cache (CACHE_DRIVER=redis, no CACHE_MAX_ENTRIES) caps entries and concurrent fills at 100.
import { cacheStoreOptionsFromEnvironment } from '/home/user/strata/src/bootstrap/cacheStoreOptions.ts';
import { createCacheStore } from '/home/user/strata/src/core/cache/createCacheStore.ts';
import { CacheRepository } from '/home/user/strata/src/core/cache/repository.ts';
const options = cacheStoreOptionsFromEnvironment({ CACHE_DRIVER: 'redis', REDIS_URL: 'redis://localhost:6379', APP_KEY_PREFIX: 'strata:audit:verify-runtime-ops', TENANCY_DRIVER: 'none' });
console.log('maxEntries', options.maxEntries, 'namespace', options.namespace);
const cache = new CacheRepository(createCacheStore(options));
await cache.flush();
let concurrent = 0, peak = 0; const t = performance.now();
const results = await Promise.allSettled(Array.from({ length: 300 }, (_, i) => cache.remember(`report:${i}`, async () => { peak = Math.max(peak, ++concurrent); await Bun.sleep(200); concurrent--; return i; })));
console.log(`300 distinct misses, 200ms loader: wall=${(performance.now() - t).toFixed(0)}ms peakLoaders=${peak} rejected=${results.filter((r) => r.status === 'rejected').length} cachedAfter=${await cache.size()}`);
await cache.flush(); await cache.close();
