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

/** The queue an application owns: its dispatch, the replay of its failed jobs and its shutdown. */
interface ApplicationQueue extends QueueDispatcher {
	/** `redis` stores jobs for `queue:work`; `sync` runs them at once, in the dispatching process. */
	readonly driver: 'sync' | 'redis';
	/**
	 * Admits a recorded job again under its stored identity and signed handoff, and resolves true.
	 * The `sync` driver runs it at once and resolves false when it failed again and its record was
	 * kept.
	 */
	retryFailedJob<TPayload extends object>(
		job: Job<TPayload>,
		record: FailedJobRecord,
	): Promise<boolean>;
	close(): void | Promise<void>;
}

export type {
	ApplicationQueue,
	JobAttemptContext,
	JobContext,
	JobFactory,
	JobWorkspaceScope,
	QueueDispatcher,
	QueueDispatchOptions,
	QueuePriority,
};
export { Job, snapshotQueuePayload };
