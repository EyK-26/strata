import {
	Job,
	type JobContext,
	type JobTenantScope,
	type QueuePriority,
} from '@getstrata/core/queue/job';

import type { FailedJobRecord } from './types';

/** A bare queue has no database or tenant, so it cannot honour a tenant database scope. */
function assertUnscopedJob(job: Job<never>): void {
	if (job.tenantScope !== undefined) {
		throw new Error('A job with tenantScope requires an application queue.');
	}
}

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

interface Queue extends QueueDispatcher {
	close?(): void | Promise<void>;
	/** Inline recovery: false retains the original row after refreshing its failure. */
	retryFailedJob?<TPayload extends object>(
		job: Job<TPayload>,
		record: FailedJobRecord,
	): Promise<boolean>;
	/** Preserve a stored logical identity on deliberate replay; reset execution controls. */
	replay?<TPayload extends object>(
		job: Job<TPayload>,
		payload: TPayload,
		jobId: string,
		options?: QueueDispatchOptions,
	): Promise<void>;
}

class SyncQueue implements Queue {
	async dispatch<TPayload extends object>(
		job: Job<TPayload>,
		payload: TPayload,
		options?: QueueDispatchOptions,
	): Promise<void> {
		if (options?.handoff !== undefined) {
			throw new Error('Identity handoff requires an application queue.');
		}

		assertUnscopedJob(job);
		await job.handle(payload);
	}
}

function createQueue(driver: 'sync'): Queue {
	if (driver !== 'sync') {
		throw new TypeError(`Unsupported bare queue driver "${driver}": expected sync.`);
	}

	return new SyncQueue();
}

export type {
	JobContext,
	JobTenantScope,
	Queue,
	QueueDispatcher,
	QueueDispatchOptions,
	QueuePriority,
};
export { createQueue, Job, SyncQueue };
