import type {
	ApplicationQueue,
	FailedJobReplayer,
	Job,
	QueueCapabilities,
	QueueDispatchOptions,
} from './index';
import type { JobRegistry } from './jobRegistry';
import { runQueueJob, snapshotQueueJobEnvelope } from './jobRunner';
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
	private readonly active = new Set<Promise<void>>();
	private closing?: Promise<void>;
	private closed = false;
	private readonly retryPolicy: QueueRetryPolicy;
	private readonly queueKeys: QueueRuntimeConfig['queueKeys'];
	constructor(
		private readonly failedJobs: Pick<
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
			dispatcher: Object.freeze({ dispatch: this.dispatch.bind(this) }),
			controller: undefined,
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
		const recordRetryFailure = this.failedJobs.recordRetryFailure.bind(this.failedJobs);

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
		recordFailure = this.failedJobs.recordFailure.bind(this.failedJobs),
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

		let failed = false;

		const publish = async () => {
			this.assertOpen();
			await this.track(
				Promise.resolve().then(async () => {
					try {
						await runQueueJob(
							envelope,
							{ runAttempt: this.failedJobs.runAttempt.bind(this.failedJobs), recordFailure },
							this.registry,
							{
								retryPolicy: this.retryPolicy,
								inline: true,
								recordFactoryFailure: true,
								onFailureRecorded: () => {
									failed = true;
								},
							},
						);
					} catch (error) {
						if (!failed) {
							throw error;
						}
					}
				}),
			);
		};

		if (!allowDeferral || !this.defer?.(publish)) {
			await publish();
		}

		return !failed;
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
