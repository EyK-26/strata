import { createAuditExporter } from '@getstrata/core/audit/exportAuditLogs';
import type { PersistenceInvocation } from '@getstrata/core/contracts/persistence';
import {
	createAppQueue,
	createSystemQueueServices,
	FAILED_JOB_SERVICE_TOKEN,
} from '@getstrata/core/queue/createAppQueue';
import { JobRegistry, QUEUE_JOB_REGISTRY_TOKEN } from '@getstrata/core/queue/jobRegistry';
import { resolveQueueConfig, resolveQueueRuntimeConfig } from '@getstrata/core/queue/queueConfig';
import type { QueueHandoff } from '@getstrata/core/queue/queueHandoff';
import { resolveTenant } from '@getstrata/core/tenant/resolveTenant';

import { CORE_CACHE_TOKEN, CORE_QUEUE_TOKEN, REDIS_URL_CONFIG_KEY } from '../config';
import type { ServiceProvider } from '../contracts';
import { discoverJobs } from '../discoverJobs';
import { registerDefaultJobs, SYSTEM_JOB_NAMES } from '../queue/defaultJobs';
import { createPrivilegedTenantResolver, type DatabaseTenantResolver } from '../tenantResolution';

function createQueueProvider(
	env: Readonly<Record<string, string | undefined>> = process.env,
	options: Readonly<{
		handoff?: QueueHandoff;
		resolveTenant?: DatabaseTenantResolver;
		operations?: PersistenceInvocation;
	}> = {},
): ServiceProvider {
	const environment = Object.freeze({ ...env });

	const retryPolicy = resolveQueueConfig(environment);

	const runtime = resolveQueueRuntimeConfig(environment);

	const operations = options.operations;

	const rls = environment.TENANCY_DRIVER === 'rls';

	return {
		name: 'core.queue',
		async register({ container, config, onCleanup, invoke }) {
			if (rls && !operations) {
				throw new Error('RLS queue providers require an operations invocation.');
			}

			if (!rls && (operations || environment.OPERATIONS_DATABASE_URL?.trim())) {
				throw new Error('Queue operations require RLS tenancy.');
			}

			const systemInvoke = operations ?? invoke;

			const invokeJob: PersistenceInvocation = (envelope, work, execution) =>
				(envelope.actor?.kind === 'system' && envelope.tenant === undefined
					? systemInvoke
					: invoke)(envelope, work, execution);

			// resolveQueueConfig already rejected unknown drivers and applied the sync default.
			const driver = retryPolicy.driver;

			config.set('queue.driver', driver);
			const failedJobs = createSystemQueueServices(invokeJob, {
				jobContext: {
					cache: container.resolve(CORE_CACHE_TOKEN),
					auditExport: createAuditExporter({
						environment,
						runSql: (work) =>
							systemInvoke(
								{ kind: 'command', actor: { kind: 'system', policy: 'audit.export' } },
								({ database }) => database.transaction(work),
							),
					}),
				},
				...(options.handoff ? { handoff: options.handoff } : {}),
				systemJobs: SYSTEM_JOB_NAMES,
				resolveTenant: createPrivilegedTenantResolver(
					systemInvoke,
					options.resolveTenant ?? resolveTenant,
				),
			});

			container.set(FAILED_JOB_SERVICE_TOKEN, failedJobs);
			const registry = new JobRegistry();

			registerDefaultJobs(registry);
			await discoverJobs(registry);
			const queue = createAppQueue(
				driver,
				config.get<string>(REDIS_URL_CONFIG_KEY) ?? environment.REDIS_URL,
				failedJobs,
				registry,
				retryPolicy,
				runtime,
			);

			onCleanup(() => queue.close?.(), 'close');
			container.set(CORE_QUEUE_TOKEN, queue);
			container.set(QUEUE_JOB_REGISTRY_TOKEN, registry);
		},
	};
}

export { createQueueProvider };
