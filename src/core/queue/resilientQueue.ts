import type {
	ApplicationQueue,
	FailedJobReplayer,
	Job,
	QueueCapabilities,
	QueueDispatchOptions,
} from './index';
import { type QueueJobEnvelope, snapshotQueueJobEnvelope } from './jobEnvelope';
import type { JobRegistry } from './jobRegistry';
import { recordQueueFailure, runQueueAttempt } from './jobRunner';
import {
	DEFAULT_QUEUE_RETRY_POLICY,
	DEFAULT_QUEUE_RUNTIME_CONFIG,
	type QueueRetryPolicy,
	type QueueRuntimeConfig,
	snapshotQueueRetryPolicy,
	snapshotQueueRuntimeConfig,
} from './queueConfig';
import type { QueueServices } from './queueServices';
import { createQueueJobId, queueKeyForPriority } from './redisQueueKeys';
import type { FailedJobRecord } from './types';

/** The sync driver: runs each job inline, and records and replays its failures. */
class ResilientQueue implements ApplicationQueue, FailedJobReplayer {
	readonly capabilities: QueueCapabilities & { readonly failedJobs: FailedJobReplayer };
	private readonly active = new Set<Promise<unknown>>();
	private closing?: Promise<void>;
	private closed = false;
	private readonly retryPolicy: QueueRetryPolicy;
	private readonly queueKeys: QueueRuntimeConfig['queueKeys'];
	constructor(
		private readonly services: Pick<
			QueueServices,
			'recordFailure' | 'recordRetryFailure' | 'runAttempt'
		>,
		private readonly registry: JobRegistry,
		retryPolicy: QueueRetryPolicy = DEFAULT_QUEUE_RETRY_POLICY,
		runtime: QueueRuntimeConfig = DEFAULT_QUEUE_RUNTIME_CONFIG,
		private readonly defer?: (work: () => Promise<void>) => boolean,
		private readonly captureIdentity?: import('./queueHandoff').CaptureQueueIdentity,
	) {
		this.retryPolicy = snapshotQueueRetryPolicy(retryPolicy);
		this.queueKeys = snapshotQueueRuntimeConfig(runtime).queueKeys;
		this.capabilities = Object.freeze({
			driver: 'sync',
			dispatcher: Object.freeze({ dispatch: this.dispatch.bind(this) }),
			failedJobs: Object.freeze({ retryFailedJob: this.retryFailedJob.bind(this) }),
		});
	}

	async dispatch<TPayload extends object>(
		job: Job<TPayload>,
		payload: TPayload,
		options?: QueueDispatchOptions,
	): Promise<void> {
		await this.admit(job, payload, options, undefined, undefined, options?.immediate !== true);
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

	async retryFailedJob<TPayload extends object>(
		job: Job<TPayload>,
		record: FailedJobRecord,
	): Promise<boolean> {
		const recordRetryFailure = this.services.recordRetryFailure.bind(this.services);

		if (this.registry.resolveName(job) !== record.job_name) {
			throw new Error('Replay job does not match the failed-job record.');
		}

		return this.admit(
			job,
			record.payload,
			record.handoff == null ? undefined : { handoff: record.handoff },
			record.job_id,
			(input) => recordRetryFailure(record.id, input),
		);
	}

	private async admit(
		job: Job,
		payload: object,
		options?: QueueDispatchOptions,
		jobId?: string,
		recordFailure = this.services.recordFailure.bind(this.services),
		allowDeferral = false,
	): Promise<boolean> {
		this.assertOpen();
		const name = this.registry.requireName(job);

		if (!this.registry.has(name)) {
			throw new Error(`Job ${name} is not registered with the inline worker.`);
		}

		const handoff =
			options?.handoff ?? (jobId === undefined ? this.captureIdentity?.(name, payload) : undefined);

		const envelope = snapshotQueueJobEnvelope({
			name,
			jobId: jobId ?? createQueueJobId(queueKeyForPriority(job.priority, this.queueKeys)),
			payload,
			attempts: 0,
			...(handoff === undefined ? {} : { handoff }),
		});

		let completed = true;

		const publish = async () => {
			this.assertOpen();
			completed = await this.track(
				Promise.resolve().then(() => this.execute(envelope, recordFailure)),
			);
		};

		if (!allowDeferral || !this.defer?.(publish)) {
			await publish();
		}

		return completed;
	}

	/** Runs a job to its end; false once its failure is recorded. */
	private async execute(
		envelope: QueueJobEnvelope,
		recordFailure: QueueServices['recordFailure'],
	): Promise<boolean> {
		while (true) {
			const outcome = await runQueueAttempt(envelope, this.services, this.registry, {
				retryPolicy: this.retryPolicy,
				inline: true,
			});

			switch (outcome.kind) {
				case 'completed':
					return true;
				case 'refused':
					throw outcome.error;
				case 'retry':
					envelope = outcome.envelope;
					break;
				case 'failed':
					await recordQueueFailure(outcome.failure, recordFailure);

					return false;
			}
		}
	}

	private assertOpen(): void {
		if (this.closed) {
			throw new Error('Queue is closed.');
		}
	}

	/** Join admitted work without consuming the dispatch caller's failure. */
	private track<T>(running: Promise<T>): Promise<T> {
		const settled = running.catch(() => {});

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
