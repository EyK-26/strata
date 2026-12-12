import type { Job, Queue, QueueDispatchOptions } from './index';
import type { JobRegistry } from './jobRegistry';
import { runQueueJob, snapshotQueueJobEnvelope } from './jobRunner';
import { type QueueRetryPolicy, resolveQueueConfig, snapshotQueueRetryPolicy } from './queueConfig';
import type { QueueServices } from './queueServices';

class ResilientQueue implements Queue {
	private readonly active = new Set<Promise<void>>();
	private closing?: Promise<void>;
	private closed = false;
	private readonly retryPolicy: QueueRetryPolicy;
	constructor(
		private readonly failedJobs: Pick<QueueServices, 'recordFailure' | 'runAttempt'>,
		private readonly registry: JobRegistry,
		retryPolicy: QueueRetryPolicy = resolveQueueConfig(),
	) {
		this.retryPolicy = snapshotQueueRetryPolicy(retryPolicy);
	}

	async dispatch<TPayload extends object>(
		job: Job<TPayload>,
		payload: TPayload,
		options?: QueueDispatchOptions,
	): Promise<void> {
		await this.admit(job, payload, options);
	}

	async replay<TPayload extends object>(
		job: Job<TPayload>,
		payload: TPayload,
		jobId: string,
		options?: QueueDispatchOptions,
	): Promise<void> {
		if (typeof jobId !== 'string' || !jobId.length) {
			throw new TypeError('Replay identity is required.');
		}

		await this.admit(job, payload, options, jobId);
	}

	private async admit<TPayload extends object>(
		job: Job<TPayload>,
		payload: TPayload,
		options?: QueueDispatchOptions,
		jobId?: string,
	): Promise<void> {
		this.assertOpen();
		const name = this.registry.resolveName(job);

		if (!name) {
			throw new Error('Job is not registered with the queue worker registry.');
		}

		const envelope = snapshotQueueJobEnvelope({
			name,
			jobId: jobId ?? crypto.randomUUID(),
			payload,
			attempts: 0,
			...(options?.handoff === undefined ? {} : { handoff: options.handoff }),
		});

		await this.track(
			Promise.resolve().then(() =>
				runQueueJob(envelope, this.failedJobs, this.registry, { retryPolicy: this.retryPolicy }),
			),
		);
	}

	private assertOpen(): void {
		if (this.closed) {
			throw new Error('Queue is closed.');
		}
	}

	/** Join admitted work without consuming the dispatch caller's failure. */
	private track(running: Promise<void>): Promise<void> {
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

export { ResilientQueue };
