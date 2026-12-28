import {
	cacheEnvSchema,
	cacheNamespace,
	type CreateCacheStoreOptions,
	snapshotCacheStoreOptions,
} from '#core/cache/createCacheStore';
import { resolveEnv } from '#core/config/envSchema';
import { appKeyPrefix } from '#core/runtime/appKeyPrefix';

/**
 * The application cache options an environment selects, shared by every construction path.
 *
 * A workspace has its own part of the cache. An application without workspaces runs
 * HTTP as workspace 1 while commands and jobs run outside it, so partitioning would
 * split their caches and leave invalidations from one side unseen by the other.
 */
function cacheStoreOptionsFromEnvironment(
	env: Readonly<Record<string, string | undefined>>,
	workspaceScoped: boolean,
): Readonly<CreateCacheStoreOptions> {
	const values = resolveEnv(cacheEnvSchema, env);

	return snapshotCacheStoreOptions({
		driver: values.CACHE_DRIVER,
		ttlMs: values.CACHE_TTL_MS,
		maxEntries: values.CACHE_MAX_ENTRIES,
		redisUrl: env.REDIS_URL || undefined,
		namespace: cacheNamespace(appKeyPrefix(env)),
		workspaceScoped,
	});
}

export { cacheStoreOptionsFromEnvironment };
