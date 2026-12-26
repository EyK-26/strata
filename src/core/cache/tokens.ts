import type { CacheLike } from '../contracts/cache';
import { createServiceToken } from '../contracts/token';

/** One canonical identity across root, cache, service-token and bootstrap entrypoints. */
const CACHE_TOKEN = createServiceToken<CacheLike>('core.cache');

export type { CacheLike } from '../contracts/cache';
export { CACHE_TOKEN };
