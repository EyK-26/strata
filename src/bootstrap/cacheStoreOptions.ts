import {
	cacheEnvSchema,
	type CreateCacheStoreOptions,
	snapshotCacheStoreOptions,
} from '@getstrata/core/cache/createCacheStore';
import { resolveEnv } from '@getstrata/core/config/envSchema';
import { isTenancyEnabled } from '@getstrata/core/tenant/tenancyConfig';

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
	const tenancyEnabled = isTenancyEnabled(env);

	const tenantScoped = overrides.tenantScoped ?? tenancyEnabled;

	const values = resolveEnv(cacheEnvSchema, env);

	return snapshotCacheStoreOptions({
		driver: values.CACHE_DRIVER,
		ttlMs: values.CACHE_TTL_MS,
		maxEntries: values.CACHE_MAX_ENTRIES,
		redisUrl: env.REDIS_URL || undefined,
		namespace: `${env.APP_KEY_PREFIX?.trim() || 'strata'}:cache:v4:`,
		tenantScoped,
	});
}

export { cacheStoreOptionsFromEnvironment };
