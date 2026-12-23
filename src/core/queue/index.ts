import {
	type DefinedJob,
	defineJob,
	Job,
	type JobAttemptContext,
	type JobContext,
	type JobDefinition,
	type JobFactory,
	type JobTenantScope,
	type QueuePriority,
} from '@getstrata/core/queue/job';

import { snapshotQueuePayload } from './queuePayload';
import type { FailedJobRecord } from './types';

interface QueueDispatchOptions {
	/** Publish even if the current transaction later rolls back. */
	readonly immediate?: boolean;
	/** Opaque authenticated identity snapshot created by application composition. */
	readonly handoff?: string;
}

/** Dispatch capability for application consumers, without replay or shutdown ownership. */
interface QueueDispatcher {
	dispatch<TPayload extends object>(
		job: Job<TPayload>,
		payload: TPayload,
		options?: QueueDispatchOptions,
	): Promise<void>;
}

/** Durable deadline and cancellation requests for one admitted job (Redis Streams only). */
interface QueueEnqueueOptions {
	/** Total lifetime including waiting and retries, from Redis server time: 1 to 2147483647 ms. */
	readonly timeoutMs?: number;
	/** Keep a control record so `cancel(jobId)` can stop the job. */
	readonly cancellable?: boolean;
}

/** Admission with a returned job ID, deadlines and cancellation, on the application's own keys. */
interface QueueController {
	enqueue<TPayload extends object>(
		job: Job<TPayload>,
		payload: TPayload,
		options?: QueueEnqueueOptions,
	): Promise<string>;
	cancel(jobId: string): Promise<boolean>;
}

/** Re-admits a recorded failed job under its stored identity and signed handoff. */
interface FailedJobReplayer {
	/**
	 * Resolves true once the job is admitted again. The inline driver runs it at once and
	 * resolves false when it failed again and the original record was kept.
	 */
	retryFailedJob<TPayload extends object>(
		job: Job<TPayload>,
		record: FailedJobRecord,
	): Promise<boolean>;
}

/**
 * What one queue transport can do. A capability the transport lacks is `undefined`; no member
 * of a present capability rejects because of the driver.
 */
interface QueueCapabilities {
	readonly dispatcher: QueueDispatcher;
	/** Job IDs, deadlines and cancellation: the Redis Streams driver only. */
	readonly controller: QueueController | undefined;
	/** Replay of recorded failed jobs, the capability `queue:retry` needs. */
	readonly failedJobs: FailedJobReplayer | undefined;
}

/** A queue transport an application owns: its dispatch, its capabilities and its shutdown. */
interface ApplicationQueue extends QueueDispatcher {
	/** Both framework drivers replay failed jobs; only Redis Streams has a controller. */
	readonly capabilities: QueueCapabilities & { readonly failedJobs: FailedJobReplayer };
	close(): void | Promise<void>;
}

export type {
	ApplicationQueue,
	DefinedJob,
	FailedJobReplayer,
	JobAttemptContext,
	JobContext,
	JobDefinition,
	JobFactory,
	JobTenantScope,
	QueueCapabilities,
	QueueController,
	QueueDispatcher,
	QueueDispatchOptions,
	QueueEnqueueOptions,
	QueuePriority,
};
export { defineJob, Job, snapshotQueuePayload };
