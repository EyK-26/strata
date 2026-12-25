import { createServiceToken } from '@getstrata/core/contracts/token';

import type { CacheLike } from '../../types/services';

import type { CacheRepository } from './repository';

/** One canonical identity across root, cache, service-token and bootstrap entrypoints. */
const CACHE_TOKEN = createServiceToken<CacheLike>('core.cache');

/** Internal application backend; execution consumers depend on CACHE_TOKEN. */
const CORE_CACHE_BACKEND_TOKEN = createServiceToken<CacheRepository>('core.cache.backend');

export type { CacheLike, CacheReader, CacheWriter } from '../../types/services';
export { CORE_CACHE_BACKEND_TOKEN, CACHE_TOKEN };
