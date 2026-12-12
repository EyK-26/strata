import { defineEnvSchema } from '@getstrata/core/config/envSchema';

import { copyApplicationConfig } from '../config/configSnapshot';

import RedisCacheStore, {
	DEFAULT_CACHE_NAMESPACE,
	normalizeRedisCacheOptions,
	type RedisCacheOptions,
	validateCacheNamespace,
} from './redisCacheStore';
import { ScopedCacheStore } from './scopedCacheStore';
import SimpleCache, { validateSimpleCacheOptions } from './simpleCache';
import SimpleCacheStore from './simpleCacheStore';
import type { CacheStore } from './store';
import { resolveTenantCacheScope } from './tenantCacheScope';

const CACHE_DRIVERS = ['array', 'redis'] as const;

type CacheDriver = (typeof CACHE_DRIVERS)[number];

/** The cache variables the framework reads, with the defaults its readers apply. */
const cacheEnvSchema = defineEnvSchema({
	CACHE_DRIVER: { oneOf: CACHE_DRIVERS, default: 'array' },
	CACHE_TTL_MS: { integer: true, minimum: 0, default: '3600000' },
	CACHE_MAX_ENTRIES: { integer: true, minimum: 1, default: '100' },
});

interface CreateCacheStoreOptions {
	driver: CacheDriver;
	ttlMs: number | null;
	/** Array-driver entry capacity; Redis uses per-entry TTL and Redis memory policy. */
	maxEntries?: number;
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

/** Validated snapshot: the namespace is resolved and the redis driver carries its URL. */
type CacheStoreSnapshot = Readonly<CreateCacheStoreOptions> &
	(
		| Readonly<{
				driver: 'redis';
				redisUrl: string;
				namespace: string;
				redis: Readonly<Required<RedisCacheOptions>>;
		  }>
		| Readonly<{ driver: 'array'; namespace: string }>
	);

/** Pure snapshot and driver validation shared by declarations and direct construction. */
function snapshotCacheStoreOptions(
	options: Readonly<CreateCacheStoreOptions>,
	requireExplicitNamespace = false,
): CacheStoreSnapshot {
	if (options === null || typeof options !== 'object' || Array.isArray(options)) {
		throw new TypeError('Cache options must be a plain data record.');
	}

	const descriptors = Object.getOwnPropertyDescriptors(options);

	// Omitted optional settings and explicit undefined have the same meaning.
	for (const key of ['redisUrl', 'redis', 'namespace', 'tenantScoped', 'maxEntries']) {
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
		validateCacheNamespace(copied.namespace);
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

		const redis = normalizeRedisCacheOptions(copied.ttlMs, copied.redis);

		return Object.freeze({
			...copied,
			driver: copied.driver,
			redisUrl: copied.redisUrl,
			namespace,
			redis,
		});
	}

	if (copied.driver !== 'array') {
		throw new TypeError('Unknown cache driver.');
	}

	validateSimpleCacheOptions(copied.ttlMs, copied.maxEntries ?? 100);

	return Object.freeze({ ...copied, driver: copied.driver, namespace });
}

function createCacheStore(options: Readonly<CreateCacheStoreOptions>): CacheStore {
	const copied = snapshotCacheStoreOptions(options);

	const store = createDriverStore(copied);

	return copied.tenantScoped === false
		? store
		: new ScopedCacheStore(store, resolveTenantCacheScope);
}

function createDriverStore(copied: CacheStoreSnapshot): CacheStore {
	if (copied.driver === 'redis') {
		return new RedisCacheStore(
			copied.redisUrl,
			copied.ttlMs,
			copied.redis,
			copied.namespace,
		);
	}

	return new SimpleCacheStore(new SimpleCache(copied.ttlMs, copied.maxEntries ?? 100));
}

export type { CacheDriver, CreateCacheStoreOptions, RedisCacheOptions };
export { CACHE_DRIVERS, cacheEnvSchema, createCacheStore, snapshotCacheStoreOptions };
