import {
	createCacheStore,
	type CreateCacheStoreOptions,
	snapshotCacheStoreOptions,
} from '#core/cache/createCacheStore';
import { CacheRepository, createGuardedCache } from '#core/cache/repository';
import { CACHE_TOKEN, CORE_CACHE_BACKEND_TOKEN } from '#core/cache/tokens';
import { CORE_EXECUTION_OPERATIONS_TOKEN } from '#core/contracts/executionOperations';
import {
	type FactoryServiceDeclaration,
	resourceService,
	type ResourceServiceDeclaration,
	service,
} from '#core/contracts/services';
import type { ResourceSpec } from '#core/runtime/application';

type CacheBindingOptions = Readonly<
	Omit<CreateCacheStoreOptions, 'namespace'> & { namespace: string }
>;

/** One application backend and a guarded value facade for each entered execution. */
function createCacheBindings(
	options: CacheBindingOptions,
): readonly [ResourceServiceDeclaration, FactoryServiceDeclaration] {
	const snapshot = snapshotCacheStoreOptions(options, true);

	return Object.freeze([
		resourceService(CORE_CACHE_BACKEND_TOKEN, {
			lifetime: 'application',
			dependencies: [] as const,
			create: (): ResourceSpec<CacheRepository> => ({
				name: 'core.cache.backend',
				open: () => ({ ok: true, value: new CacheRepository(createCacheStore(snapshot)) }),
				close: (backend) => backend.close(),
			}),
		}),
		service(CACHE_TOKEN, {
			lifetime: 'execution',
			dependencies: [CORE_CACHE_BACKEND_TOKEN, CORE_EXECUTION_OPERATIONS_TOKEN] as const,
			create: (backend, operations) => createGuardedCache(backend, operations),
		}),
	] as const);
}

export type { CacheBindingOptions };
export { createCacheBindings };
