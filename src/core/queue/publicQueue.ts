import { deferUntilCommit } from '../database/transactionSession';

import FailedJobService from './failedJobService.ts';
import type { Job } from './index.ts';
import type { JobRegistry } from './jobRegistry.ts';
import { runQueueJob } from './jobRunner.ts';
import {
	DEFAULT_QUEUE_RETRY_POLICY,
	DEFAULT_QUEUE_RUNTIME_CONFIG,
	type QueueRetryPolicy,
	type QueueRuntimeConfig,
	snapshotQueueConcurrency,
	snapshotQueueRetryPolicy,
	snapshotQueueRuntimeConfig,
} from './queueConfig';
import {
	createFailedJobService,
	createQueueServices,
	createSystemQueueServices,
	type QueueServices,
} from './queueServices';
import { RedisStreamsQueue, RedisStreamsWorker } from './redisStreams';
import type { StreamWorkerServices } from './redisStreamsWorker';
import { ResilientQueue } from './resilientQueue.ts';

function createTrackedJob<TPayload extends object>(
	registry: JobRegistry,
	name: string,
	job: Job<TPayload>,
): Job<TPayload> {
	return registry.track(name, job);
}

interface ProductionQueueOptions {
	redisUrl?: string;
	failedJobs: QueueServices;
	registry: JobRegistry;
	captureIdentity?: import('./queueHandoff').CaptureQueueIdentity;
	retryPolicy?: QueueRetryPolicy;
	runtime?: QueueRuntimeConfig;
}

/** The application queue for QUEUE_DRIVER: Redis Streams, or the inline sync driver. */
function createProductionQueue(driver: 'redis', options: ProductionQueueOptions): RedisStreamsQueue;
function createProductionQueue(driver: 'sync', options: ProductionQueueOptions): ResilientQueue;
function createProductionQueue(
	driver: 'sync' | 'redis',
	options: ProductionQueueOptions,
): RedisStreamsQueue | ResilientQueue;
function createProductionQueue(
	driver: 'sync' | 'redis',
	options: ProductionQueueOptions,
): RedisStreamsQueue | ResilientQueue {
	const failedJobs = options.failedJobs;

	if (driver === 'redis') {
		if (!options.redisUrl) {
			throw new Error('QUEUE_DRIVER="redis" requires REDIS_URL to be set.');
		}

		const runtime = snapshotQueueRuntimeConfig(options.runtime ?? DEFAULT_QUEUE_RUNTIME_CONFIG);

		return new RedisStreamsQueue(
			options.redisUrl,
			options.registry,
			runtime.queueKeys,
			deferUntilCommit,
			runtime.commandTimeoutMs,
			options.captureIdentity,
		);
	}

	if (driver !== 'sync') {
		throw new TypeError('QUEUE_DRIVER must be sync or redis.');
	}

	return new ResilientQueue(
		failedJobs,
		options.registry,
		snapshotQueueRetryPolicy(options.retryPolicy ?? DEFAULT_QUEUE_RETRY_POLICY),
		options.runtime,
		deferUntilCommit,
		options.captureIdentity,
	);
}

function createQueueWorker(
	redisUrl: string,
	failedJobs: StreamWorkerServices,
	registry: JobRegistry,
	options: {
		readonly runtime?: QueueRuntimeConfig;
		readonly retryPolicy?: QueueRetryPolicy;
		readonly concurrency?: number;
	} = {},
): RedisStreamsWorker {
	const runtime = snapshotQueueRuntimeConfig(options.runtime ?? DEFAULT_QUEUE_RUNTIME_CONFIG);

	const retry = snapshotQueueRetryPolicy(options.retryPolicy ?? DEFAULT_QUEUE_RETRY_POLICY);

	return new RedisStreamsWorker(
		redisUrl,
		failedJobs,
		registry,
		5,
		runtime.queueKeys,
		retry,
		runtime.visibilityMs,
		snapshotQueueConcurrency(
			options.concurrency === undefined ? (runtime.concurrency ?? 1) : options.concurrency,
		),
	);
}

export type { QueueHandoff, QueueIdentity } from '@getstrata/core/queue/queueHandoff';
export { createIdentityQueue, createQueueHandoff } from '@getstrata/core/queue/queueHandoff';
export type { QueueInvocation, QueueInvocationConfig, QueueServices } from './queueServices';
export {
	createFailedJobService,
	createProductionQueue,
	createQueueServices,
	createQueueWorker,
	createSystemQueueServices,
	createTrackedJob,
	FailedJobService,
	RedisStreamsQueue,
	RedisStreamsWorker,
	ResilientQueue,
	runQueueJob,
};
export {
	createJobFlowMigration,
	JobFlows,
	type JobFlowProgress,
	type JobFlowStep,
} from './jobFlows';
