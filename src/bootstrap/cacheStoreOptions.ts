import {
	cacheEnvSchema,
	cacheNamespace,
	type CreateCacheStoreOptions,
	snapshotCacheStoreOptions,
} from '#core/cache/createCacheStore';
import { resolveEnv } from '#core/config/envSchema';
import { appKeyPrefix } from '#core/runtime/appKeyPrefix';
import { isTenancyEnabled } from '#core/tenant/tenancyConfig';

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
		namespace: cacheNamespace(appKeyPrefix(env)),
		tenantScoped,
	});
}

export { cacheStoreOptionsFromEnvironment };
