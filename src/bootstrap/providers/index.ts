import type { QueueConfig } from '@getstrata/core/queue/queueConfig';
import { createStorageDriver, resolveStorageConfig } from '@getstrata/core/storage/storage';
import type { PageRenderer } from '@getstrata/core/view';

import type { ServiceProvider } from '../contracts';

import authProvider from './auth';
import { createCacheProvider } from './cacheProvider';
import { resolveCoreProviderConfig } from './config';
import { createPolicyProvider } from './policy';
import { createQueueProvider } from './queue';
import { createStorageProvider } from './storage';
import { createTracingProvider } from './tracing';
import { createViewProvider } from './view';

function createCoreProviders(
	env: Readonly<Record<string, string | undefined>>,
	renderPage?: PageRenderer,
	options: Readonly<{ queue?: ServiceProvider; queueConfig?: Readonly<QueueConfig> }> = {},
): ServiceProvider[] {
	env = Object.freeze({ ...env });

	const {
		provider: configProvider,
		cache,
		queue,
	} = resolveCoreProviderConfig(env, options.queueConfig);

	const cacheProvider = createCacheProvider(env, cache);

	const storageProvider = createStorageProvider(createStorageDriver(resolveStorageConfig(env)));

	return [
		configProvider,
		createTracingProvider({ env }),
		cacheProvider,
		storageProvider,
		authProvider,
		createPolicyProvider(env),
		options.queue ?? createQueueProvider(env, { config: queue }),
		createViewProvider({ env, renderPage }),
	];
}

export { resolveHttpResponsePolicy } from './config';
export { createCoreProviders };
