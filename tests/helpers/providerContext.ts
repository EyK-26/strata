import { CacheRepository } from '@getstrata/core/cache/repository';
import { SimpleCache } from '@getstrata/core/cache/simpleCache';
import { SimpleCacheStore } from '@getstrata/core/cache/simpleCacheStore';
import { createDatabaseBindings } from '@getstrata/core/database/bindings';
import { LocalStorageDriver, StorageManager } from '@getstrata/core/storage/storage';

import type { AssemblyStep } from '../../src/bootstrap/application/assembly';
import {
	type ApplicationContextHandle,
	type ApplicationContextOptions,
	createApplicationContext,
	type InitializedAppContext,
} from '../../src/bootstrap/application/context';

import { UNOPENED_POSTGRES } from './isolatedPostgres';

/** Options for `defineApplication`'s provider adapter; `providersFromScope` adds to the listed providers. */
export type ProviderContextOptions = Omit<ApplicationContextOptions, 'providersFromScope'> &
	Partial<Pick<ApplicationContextOptions, 'providersFromScope'>>;

/**
 * The adapter `defineApplication` runs its `ServiceProvider`s through (module providers, context
 * providers and its own), given the providers one boot selects, in order.
 */
export function providerContext(
	providers: readonly AssemblyStep[],
	options: ProviderContextOptions = unopenedContextOptions(),
): ApplicationContextHandle {
	const fromScope = options.providersFromScope;

	return createApplicationContext({
		...options,
		providersFromScope: (scope) => [...providers, ...(fromScope?.(scope) ?? [])],
	});
}

export function startProviderContext(
	providers: readonly AssemblyStep[],
	options?: ProviderContextOptions,
): Promise<InitializedAppContext> {
	return providerContext(providers, options).start();
}

/** A definition whose only service is a PostgreSQL pool that is never opened. */
export function unopenedContextOptions(): ProviderContextOptions {
	return {
		connection: 'main',
		definition: {
			providers: [],
			services: createDatabaseBindings({
				default: 'main',
				connections: { main: UNOPENED_POSTGRES },
			}),
		},
	};
}

/** The cache and storage every context must publish, kept in memory and closed with it. */
export function inMemoryDependencies(): AssemblyStep {
	return {
		name: 'test.in-memory-dependencies',
		register({ dependencies, onCleanup }) {
			const cache = new CacheRepository(new SimpleCacheStore(new SimpleCache(60_000, 20)));

			dependencies.cache = cache;
			dependencies.storage = new StorageManager(new LocalStorageDriver());
			onCleanup(() => cache.close());
		},
	};
}
