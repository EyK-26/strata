import type { PersistenceInvocation } from '@getstrata/core/contracts/persistence';
import { CORE_FAILED_JOB_REPLAYER_TOKEN } from '@getstrata/core/contracts/serviceTokens';
import {
	createProductionQueue,
	FAILED_JOB_SERVICE_TOKEN,
} from '@getstrata/core/queue/createAppQueue';
import { JobRegistry, QUEUE_JOB_REGISTRY_TOKEN } from '@getstrata/core/queue/jobRegistry';
import {
	type QueueConfig,
	type QueueRuntimeConfig,
	resolveQueueConfig,
	resolveQueueRuntimeConfig,
	snapshotQueueRuntimeConfig,
} from '@getstrata/core/queue/queueConfig';

import {
	type ApplicationQueueIdentity,
	assertOperationsAuthority,
	createApplicationAuditExporter,
	createApplicationQueueServices,
} from '../application/services';
import { CORE_CACHE_TOKEN, CORE_QUEUE_TOKEN, REDIS_URL_CONFIG_KEY } from '../config';
import type { ServiceProvider } from '../contracts';
import { discoverJobs } from '../discoverJobs';
import { registerDefaultJobs } from '../queue/defaultJobs';
import type { DatabaseTenantResolver } from '../tenantResolution';

/**
 * The queue of the provider-based context (`createAppContext`), registered from the same
 * composition as `defineApp`: one operations check, one audit exporter, one admission policy.
 */
function createQueueProvider(
	env: Readonly<Record<string, string | undefined>>,
	options: Readonly<{
		queueIdentity?: ApplicationQueueIdentity;
		resolveTenant?: DatabaseTenantResolver;
		operations?: PersistenceInvocation;
		/** A queue policy already resolved from the owning snapshot. */
		config?: Readonly<QueueConfig>;
		runtime?: QueueRuntimeConfig;
	}> = {},
): ServiceProvider {
	const environment = Object.freeze({ ...env });

	const retryPolicy = options.config
		? Object.freeze({ ...options.config })
		: resolveQueueConfig(environment);

	const runtime = options.runtime
		? snapshotQueueRuntimeConfig(options.runtime)
		: resolveQueueRuntimeConfig(environment);

	return {
		name: 'core.queue',
		async register({ container, config, onCleanup, invoke }) {
			assertOperationsAuthority(environment, invoke, options.operations);

			const operations = options.operations ?? invoke;

			// resolveQueueConfig already rejected unknown drivers and applied the sync default.
			const driver = retryPolicy.driver;

			config.set('queue.driver', driver);
			const failedJobs = createApplicationQueueServices(invoke, {
				operations,
				queueIdentity: options.queueIdentity,
				resolveTenant: options.resolveTenant,
				jobContext: {
					cache: container.resolve(CORE_CACHE_TOKEN),
					auditExport: createApplicationAuditExporter(environment, operations),
				},
			});

			container.set(FAILED_JOB_SERVICE_TOKEN, failedJobs);
			const registry = new JobRegistry();

			registry.attachServices(container);
			registerDefaultJobs(registry);
			await discoverJobs(registry);
			const queue = createProductionQueue(driver, {
				redisUrl: config.get<string>(REDIS_URL_CONFIG_KEY) ?? environment.REDIS_URL,
				failedJobs,
				registry,
				retryPolicy,
				runtime,
			});

			onCleanup(() => queue.close(), 'close');
			container.set(CORE_QUEUE_TOKEN, queue.capabilities.dispatcher);
			container.set(CORE_FAILED_JOB_REPLAYER_TOKEN, queue.capabilities.failedJobs);
			container.set(QUEUE_JOB_REGISTRY_TOKEN, registry);
		},
	};
}

export { createQueueProvider };
