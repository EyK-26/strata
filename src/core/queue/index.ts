import {
	Job,
	type JobContext,
	type JobTenantScope,
	type QueuePriority,
} from '@getstrata/core/queue/job';

/** A bare queue has no database or tenant, so it cannot honour a tenant database scope. */
function assertUnscopedJob(job: Job<never>): void {
	if (job.tenantScope !== undefined) {
		throw new Error('A job with tenantScope requires an application queue.');
	}
}

interface QueueDispatchOptions {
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

class AsyncQueue implements Queue {
	private readonly active = new Set<Promise<void>>();
	private closing?: Promise<void>;
	private closed = false;

	protected assertOpen(): void {
		if (this.closed) {
			throw new Error('Async queue is closed.');
		}
	}

	/** Join admitted work without consuming the dispatch caller's failure. */
	protected track(running: Promise<void>): Promise<void> {
		const settled = running.then(
			() => {},
			() => {},
		);

		this.active.add(settled);
		void settled.then(() => {
			this.active.delete(settled);
		});

		return running;
	}

	protected enqueue(task: () => Promise<void>, onError: (error: unknown) => void): void {
		this.assertOpen();
		const running = new Promise<void>((resolve) => {
			setTimeout(() => {
				void Promise.resolve().then(task).catch(onError).finally(resolve);
			}, 0);
		});

		this.track(running);
	}

	async dispatch<TPayload extends object>(
		job: Job<TPayload>,
		payload: TPayload,
		options?: QueueDispatchOptions,
	): Promise<void> {
		if (options?.handoff !== undefined) {
			throw new Error('Identity handoff requires an application queue.');
		}

		assertUnscopedJob(job);
		this.enqueue(
			() => job.handle(payload),
			(error) => {
				console.error('[AsyncQueue] Job failed:', error);
			},
		);
	}

	close(): Promise<void> {
		this.closing ??= (async () => {
			// Producers must be quiescent first. Admitted jobs may enqueue child jobs.
			while (this.active.size) {
				await Promise.all([...this.active]);
			}

			this.closed = true;
		})();

		return this.closing;
	}
}

function createQueue(driver: 'sync' | 'async'): Queue {
	return driver === 'async' ? new AsyncQueue() : new SyncQueue();
}

export type {
	JobContext,
	JobTenantScope,
	Queue,
	QueueDispatcher,
	QueueDispatchOptions,
	QueuePriority,
};
export { AsyncQueue, createQueue, Job, SyncQueue };
