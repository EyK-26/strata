import { copyApplicationConfig } from '../config/configSnapshot';

import RedisCacheStore, {
	DEFAULT_CACHE_NAMESPACE,
	normalizeRedisCacheOptions,
	REDIS_CACHE_MAX_TAGS,
	type RedisCacheOptions,
	validateCacheNamespace,
} from './redisCacheStore';
import { ScopedCacheStore } from './scopedCacheStore';
import SimpleCache, { validateSimpleCacheOptions } from './simpleCache';
import SimpleCacheStore from './simpleCacheStore';
import type { CacheStore } from './store';
import { resolveTenantCacheScope } from './tenantCacheScope';

type CacheDriver = 'array' | 'redis';

interface CreateCacheStoreOptions {
	driver: CacheDriver;
	ttlMs: number | null;
	maxEntries: number;
	redisUrl?: string;
	redis?: Readonly<RedisCacheOptions>;
	namespace?: string;
	/**
	 * Partition entries by the active tenant (default true). Work outside any tenant
	 * uses the application-wide cache. Set false only when keys are tenant-qualified
	 * by the application itself.
	 */
	tenantScoped?: boolean;
}

/** Pure snapshot and driver validation shared by declarations and direct construction. */
function snapshotCacheStoreOptions(
	options: Readonly<CreateCacheStoreOptions>,
	requireExplicitNamespace = false,
): Readonly<CreateCacheStoreOptions> {
	if (options === null || typeof options !== 'object' || Array.isArray(options)) {
		throw new TypeError('Cache options must be a plain data record.');
	}

	const descriptors = Object.getOwnPropertyDescriptors(options);

	// Omitted optional settings and explicit undefined have the same meaning.
	for (const key of ['redisUrl', 'redis', 'namespace', 'tenantScoped']) {
		const descriptor = descriptors[key];

		if (descriptor && 'value' in descriptor && descriptor.value === undefined) {
			delete descriptors[key];
		}
	}

	// Same fields as options, minus explicit undefined values.
	const data: Readonly<CreateCacheStoreOptions> = Object.create(
		Object.getPrototypeOf(options),
		descriptors,
	);

	const copied = copyApplicationConfig(data);

	if (requireExplicitNamespace) {
		validateCacheNamespace(copied.namespace as string);
	}

	const namespace = copied.namespace === undefined ? DEFAULT_CACHE_NAMESPACE : copied.namespace;

	validateCacheNamespace(namespace);

	if (copied.tenantScoped !== undefined && typeof copied.tenantScoped !== 'boolean') {
		throw new TypeError('Cache tenantScoped must be a boolean.');
	}

	if (copied.driver === 'redis') {
		if (typeof copied.redisUrl !== 'string' || !copied.redisUrl) {
			throw new Error('CACHE_DRIVER="redis" requires REDIS_URL to be set.');
		}

		const redis = normalizeRedisCacheOptions(copied.ttlMs, copied.maxEntries, copied.redis);

		return Object.freeze({ ...copied, namespace, redis });
	}

	if (copied.driver !== 'array') {
		throw new TypeError('Unknown cache driver.');
	}

	validateSimpleCacheOptions(copied.ttlMs, copied.maxEntries);

	return Object.freeze({ ...copied, namespace });
}

function createCacheStore(options: Readonly<CreateCacheStoreOptions>): CacheStore {
	const copied = snapshotCacheStoreOptions(options);

	const store = createDriverStore(copied);

	return copied.tenantScoped === false
		? store
		: new ScopedCacheStore(store, resolveTenantCacheScope, {
				maxStoreTags: copied.driver === 'redis' ? REDIS_CACHE_MAX_TAGS : undefined,
			});
}

function createDriverStore(copied: Readonly<CreateCacheStoreOptions>): CacheStore {
	if (copied.driver === 'redis') {
		return new RedisCacheStore(
			copied.redisUrl as string,
			copied.ttlMs,
			copied.maxEntries,
			copied.redis,
			copied.namespace,
		);
	}

	return new SimpleCacheStore(new SimpleCache(copied.ttlMs, copied.maxEntries));
}

export type { CacheDriver, CreateCacheStoreOptions, RedisCacheOptions };
export { createCacheStore, snapshotCacheStoreOptions };
