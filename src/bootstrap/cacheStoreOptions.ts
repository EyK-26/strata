import {
	type CreateCacheStoreOptions,
	isCacheDriver,
	snapshotCacheStoreOptions,
} from '@getstrata/core/cache/createCacheStore';
import { isTenancyEnabled } from '@getstrata/core/tenant/tenancyConfig';

const DEFAULT_TTL_MS = 3_600_000;

const DEFAULT_MAX_ENTRIES = 100;

/**
 * The application cache options an environment selects, shared by every construction path.
 *
 * Tenant partitions apply only when tenancy is enabled. A single-tenant application runs
 * HTTP as its one tenant while commands and jobs run outside it, so partitioning would
 * split their caches and leave invalidations from one side unseen by the other.
 */
function cacheStoreOptionsFromEnvironment(
	env: Readonly<Record<string, string | undefined>>,
	overrides: Readonly<{ tenantScoped?: boolean }> = {},
): Readonly<CreateCacheStoreOptions> {
	// Read first: an invalid tenancy driver is reported before an unknown cache driver.
	const tenantScoped = overrides.tenantScoped ?? isTenancyEnabled(env);

	const driver = env.CACHE_DRIVER ?? 'array';

	if (!isCacheDriver(driver)) {
		// The same rejection snapshotCacheStoreOptions gives an unknown driver.
		throw new TypeError('Unknown cache driver.');
	}

	return snapshotCacheStoreOptions({
		driver,
		ttlMs: Number(env.CACHE_TTL_MS ?? DEFAULT_TTL_MS),
		maxEntries: Number(env.CACHE_MAX_ENTRIES ?? DEFAULT_MAX_ENTRIES),
		redisUrl: env.REDIS_URL || undefined,
		namespace: `${env.APP_KEY_PREFIX?.trim() || 'strata'}:cache:v4:`,
		tenantScoped,
	});
}

export { cacheStoreOptionsFromEnvironment };
