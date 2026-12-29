import { deferUntilCommit } from '../database/transactionSession';

import type { JobRegistry } from './jobRegistry.ts';
import {
	DEFAULT_QUEUE_RETRY_POLICY,
	DEFAULT_QUEUE_RUNTIME_CONFIG,
	type QueueRetryPolicy,
	type QueueRuntimeConfig,
} from './queueConfig';
import type { QueueServices } from './queueServices';
import { RedisStreamsQueue } from './redisStreams';
import { RedisStreamsWorker } from './redisStreamsWorker';
import type { StreamWorkerServices } from './redisStreamsWorker';
import { ResilientQueue } from './resilientQueue.ts';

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

		const runtime = options.runtime ?? DEFAULT_QUEUE_RUNTIME_CONFIG;

		return new RedisStreamsQueue(
			options.redisUrl,
			options.registry,
			runtime.queueKeys,
			deferUntilCommit,
			runtime.commandTimeoutMs,
			options.captureIdentity,
		);
	}

	return new ResilientQueue(
		failedJobs,
		options.registry,
		options.retryPolicy ?? DEFAULT_QUEUE_RETRY_POLICY,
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
	} = {},
): RedisStreamsWorker {
	const runtime = options.runtime ?? DEFAULT_QUEUE_RUNTIME_CONFIG;

	const retry = options.retryPolicy ?? DEFAULT_QUEUE_RETRY_POLICY;

	return new RedisStreamsWorker(
		redisUrl,
		failedJobs,
		registry,
		5,
		runtime.queueKeys,
		retry,
		runtime.visibilityMs,
		runtime.concurrency,
		runtime.commandTimeoutMs,
	);
}

export { createProductionQueue, createQueueWorker };
