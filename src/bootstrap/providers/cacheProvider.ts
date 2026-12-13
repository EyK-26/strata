import {
	type CreateCacheStoreOptions,
	createCacheStore,
	snapshotCacheStoreOptions,
} from '@getstrata/core/cache/createCacheStore';
import { CacheRepository } from '@getstrata/core/cache/repository';

import { cacheStoreOptionsFromEnvironment } from '../cacheStoreOptions';
import { CORE_CACHE_TOKEN } from '../config';
import type { ServiceProvider } from '../contracts';

function createCacheProvider(
	env: Readonly<Record<string, string | undefined>>,
	resolved?: Readonly<CreateCacheStoreOptions>,
): ServiceProvider {
	const options = resolved
		? snapshotCacheStoreOptions(resolved)
		: cacheStoreOptionsFromEnvironment(env);

	return Object.freeze({
		name: 'core.cache',
		register({
			container,
			dependencies,
			onCleanup,
		}: Parameters<NonNullable<ServiceProvider['register']>>[0]) {
			container.singleton(CORE_CACHE_TOKEN, () => {
				const cache = new CacheRepository(createCacheStore(options));

				onCleanup(() => cache.close());

				return cache;
			});
			dependencies.cache = container.resolve(CORE_CACHE_TOKEN);
		},
	});
}

export { createCacheProvider };
