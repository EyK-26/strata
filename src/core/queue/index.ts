import {
	Job,
	type JobAttemptContext,
	type JobContext,
	type JobFactory,
	type JobWorkspaceScope,
	type QueuePriority,
} from './job';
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
	/** `redis` stores jobs for `queue:work`; `sync` runs them at once, in the dispatching process. */
	readonly driver: 'sync' | 'redis';
	readonly dispatcher: QueueDispatcher;
	/** Replay of recorded failed jobs, the capability `queue:retry` needs. */
	readonly failedJobs: FailedJobReplayer | undefined;
}

/** A queue transport an application owns: its dispatch, its capabilities and its shutdown. */
interface ApplicationQueue extends QueueDispatcher {
	/** Both framework drivers replay failed jobs. */
	readonly capabilities: QueueCapabilities & { readonly failedJobs: FailedJobReplayer };
	close(): void | Promise<void>;
}

export type {
	ApplicationQueue,
	FailedJobReplayer,
	JobAttemptContext,
	JobContext,
	JobFactory,
	JobWorkspaceScope,
	QueueCapabilities,
	QueueDispatcher,
	QueueDispatchOptions,
	QueuePriority,
};
export { Job, snapshotQueuePayload };
