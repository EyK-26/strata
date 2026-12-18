import { createAppContext, type InitializedAppContext } from '@getstrata/bootstrap/context';
import type { AppModule } from '@getstrata/bootstrap/contracts';
import { createDatabaseReadinessBindings } from '@getstrata/bootstrap/databaseReadiness';
import {
	assertOperationsDatabase,
	resolveOperationsDatabase,
} from '@getstrata/bootstrap/operationsDatabase';
import { createPersistenceInvocation } from '@getstrata/bootstrap/persistenceInvocation';
import { createCoreProviders } from '@getstrata/bootstrap/providers';
import { createQueueProvider } from '@getstrata/bootstrap/providers/queue';
import { assertProductionSecrets } from '@getstrata/bootstrap/secretsGuard';
import type { QueueCommandApplication } from '@getstrata/cli/queueFailed';
import { resolveEnv } from '@getstrata/core/config/envSchema';
import type { Application } from '@getstrata/core/contracts/application';
import type { ServiceContainerLike } from '@getstrata/core/contracts/container';
import type { PersistenceInvocation } from '@getstrata/core/contracts/persistence';
import {
	CORE_FAILED_JOB_REPLAYER_TOKEN,
	CORE_QUEUE_TOKEN,
} from '@getstrata/core/contracts/serviceTokens';
import { createServiceToken } from '@getstrata/core/contracts/token';
import { createDatabaseBindings } from '@getstrata/core/database/bindings';
import type { DatabaseSession } from '@getstrata/core/database/session';
import { lifecycleEnvSchema } from '@getstrata/core/lifecycle/gracefulShutdown';
import type { QueueDispatcher } from '@getstrata/core/queue';
import { FAILED_JOB_SERVICE_TOKEN, type QueueServices } from '@getstrata/core/queue/createAppQueue';
import { failedJobRepository } from '@getstrata/core/queue/failedJobRepository';
import { QUEUE_JOB_REGISTRY_TOKEN } from '@getstrata/core/queue/jobRegistry';
import { resolveQueueConfig, resolveQueueRuntimeConfig } from '@getstrata/core/queue/queueConfig';
import {
	createQueueWorkerTransport,
	type QueueWorkerTransport,
} from '@getstrata/core/queue/queueWorkerTransport';

/** Process entrypoint snapshot; pool ownership belongs to this one application. */
async function bootQueueApplication(
	withWorker = false,
	bootOptions: {
		readonly modules?: readonly AppModule[];
		readonly environment?: Readonly<Record<string, string | undefined>>;
	} = {},
): Promise<
	QueueCommandApplication & {
		context: InitializedAppContext;
		queue: QueueDispatcher;
		operations?: PersistenceInvocation;
		/** The owned worker transport, including its Redis outage metrics. */
		worker?: QueueWorkerTransport;
	}
> {
	const environment = Object.freeze({ ...(bootOptions.environment ?? process.env) });

	const runtime = resolveQueueRuntimeConfig(environment);

	const retryPolicy = resolveQueueConfig(environment);

	const { SHUTDOWN_TIMEOUT_MS: shutdownTimeoutMs, POST_COMMIT_TIMEOUT_MS: postCommitTimeoutMs } =
		resolveEnv(lifecycleEnvSchema, environment);

	assertProductionSecrets(environment);
	const url = environment.DATABASE_URL;

	if (!url) {
		throw new Error('Queue commands require DATABASE_URL.');
	}

	const driver = environment.DB_CONNECTION ?? 'pgsql';

	if (driver === 'sqlite' || /^sqlite:/i.test(url)) {
		throw new Error(
			'Queue commands no longer support SQLite; set DATABASE_URL to a postgres:// or postgresql:// URL.',
		);
	}

	if (!['pgsql', 'postgres', 'postgresql'].includes(driver)) {
		throw new Error('Unsupported queue database driver.');
	}

	const connection = 'primary';

	const options = { driver: 'pgsql' as const, url };

	const rls = environment.TENANCY_DRIVER === 'rls';

	if (!rls && environment.OPERATIONS_DATABASE_URL?.trim()) {
		throw new Error('Queue operations require RLS tenancy.');
	}

	const privileged = rls ? resolveOperationsDatabase(environment, options) : undefined;

	const redisUrl = environment.REDIS_URL;

	if (withWorker && !redisUrl) {
		throw new Error('queue:work requires REDIS_URL to be set.');
	}

	if (privileged) {
		await assertOperationsDatabase(privileged, undefined, options);
	}

	const isolated = privileged
		? { connection: 'operations', token: createServiceToken<DatabaseSession>('queue.operations') }
		: undefined;

	let owner: Application;

	const operations: PersistenceInvocation | undefined = isolated
		? (...args) => createPersistenceInvocation(owner, isolated.token)(...args)
		: undefined;

	let queueContainer: ServiceContainerLike;

	const selectedServices = () => queueContainer.resolve(FAILED_JOB_SERVICE_TOKEN);

	const workerServices: Pick<
		QueueServices,
		'admit' | 'assertStorageReady' | 'recordFailure' | 'runAttempt'
	> = {
		admit: (...args) => selectedServices().admit(...args),
		assertStorageReady: () => selectedServices().assertStorageReady(),
		recordFailure: (input) => selectedServices().recordFailure(input),
		runAttempt: (...args) => selectedServices().runAttempt(...args),
	};

	const worker =
		withWorker && redisUrl
			? createQueueWorkerTransport({
					redisUrl,
					queueServices: workerServices,
					runtime,
					retryPolicy,
					registry: () => queueContainer.resolve(QUEUE_JOB_REGISTRY_TOKEN),
				})
			: undefined;

	const modules = bootOptions.modules ?? [];

	const context = await createAppContext(
		[
			...createCoreProviders(environment, undefined, {
				queue: createQueueProvider(environment, { operations, config: retryPolicy, runtime }),
				queueConfig: retryPolicy,
			}),
			...modules.flatMap((module) => module.providers ?? []),
			{
				name: 'queue.command-bindings',
				register({ container }) {
					queueContainer = container;
				},
			},
		],
		{
			connection,
			onConstructed: ({ application }) => {
				owner = application;

				return undefined;
			},
			definition: {
				providers: [],
				shutdownTimeoutMs,
				postCommitTimeoutMs,
				transports: worker ? [worker.transport] : [],
				services: [
					...(rls
						? createDatabaseReadinessBindings(connection, {
								...environment,
								APP_DATABASE_URL: url,
							})
						: []),
					...createDatabaseBindings({
						default: connection,
						connections: privileged
							? { [connection]: options, operations: privileged }
							: { [connection]: options },
						isolated,
						repositories: [failedJobRepository],
					}),
				],
			},
		},
	);

	return {
		context,
		config: { shutdownTimeoutMs },
		...(operations ? { operations } : {}),
		registry: context.container.get(QUEUE_JOB_REGISTRY_TOKEN),
		application: context.application,
		...(worker ? { worker } : {}),
		invoke: context.invoke,
		queueServices: context.container.get<QueueServices>(FAILED_JOB_SERVICE_TOKEN),
		queue: context.container.get(CORE_QUEUE_TOKEN),
		queueCapabilities: Object.freeze({
			failedJobs: context.container.get(CORE_FAILED_JOB_REPLAYER_TOKEN),
		}),
	};
}

export { bootQueueApplication };
