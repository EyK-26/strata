import {
	createRedisCommandChannel,
	type RedisCommandChannel,
	type RedisCommandClient,
} from '../runtime/redisCommandChannel';
import { currentTraceparent } from '../tracing/traceContext';

import type {
	ApplicationQueue,
	FailedJobReplayer,
	Job,
	QueueCapabilities,
	QueueDispatchOptions,
} from './index';
import { serializeQueueJobEnvelope } from './jobEnvelope';
import type { JobRegistry } from './jobRegistry';
import { DEFAULT_QUEUE_COMMAND_TIMEOUT_MS, readQueueCommandTimeoutMs } from './queueConfig';
import { snapshotQueuePayload } from './queuePayload';
import { queueRedisDeadline } from './redisCodes';
import {
	createQueueJobId,
	defaultQueueKeys,
	queueKeyForPriority,
	streamQueueKey,
} from './redisQueueKeys';
import type { FailedJobRecord } from './types';

class RedisStreamsQueue implements ApplicationQueue, FailedJobReplayer {
	readonly capabilities: QueueCapabilities & { readonly failedJobs: FailedJobReplayer };
	private readonly channel: RedisCommandChannel;
	constructor(
		redisUrl: string,
		private readonly registry: JobRegistry,
		private readonly queueKeys: readonly [string, string, string] = defaultQueueKeys(),
		private readonly defer?: (work: () => Promise<void>) => boolean,
		commandTimeoutMs = DEFAULT_QUEUE_COMMAND_TIMEOUT_MS,
		private readonly captureIdentity?: import('./queueHandoff').CaptureQueueIdentity,
	) {
		this.queueKeys = Object.freeze([...queueKeys]);
		const timeoutMs = readQueueCommandTimeoutMs({
			QUEUE_COMMAND_TIMEOUT_MS: String(commandTimeoutMs),
		});

		this.channel = createRedisCommandChannel({
			redisUrl,
			timeoutMs,
			deadlineError: () =>
				Object.assign(
					new Error(
						`Queue Redis call did not finish within ${timeoutMs} ms (QUEUE_COMMAND_TIMEOUT_MS). The job may still have been enqueued.`,
					),
					{ code: queueRedisDeadline },
				),
			closedError: () => new Error('Redis Streams queue is closed.'),
		});
		this.capabilities = Object.freeze({
			driver: 'redis',
			dispatcher: Object.freeze({ dispatch: this.dispatch.bind(this) }),
			failedJobs: Object.freeze({ retryFailedJob: this.retryFailedJob.bind(this) }),
		});
	}
	close(): void {
		this.channel.close();
	}
	/**
	 * Runs one operation's Redis calls within the command timeout. A connection whose call
	 * failed is replaced, so a late reply can never be read as another call's.
	 */
	private command<T>(work: (client: RedisCommandClient) => Promise<T>): Promise<T> {
		return this.channel.run(work);
	}
	async dispatch<TPayload extends object>(
		job: Job<TPayload>,
		payload: TPayload,
		options?: QueueDispatchOptions,
	): Promise<void> {
		await this.admit(job, payload, undefined, options?.handoff, options?.immediate !== true);
	}
	async replay<TPayload extends object>(
		job: Job<TPayload>,
		payload: TPayload,
		jobId: string,
		options?: QueueDispatchOptions,
	): Promise<void> {
		const prefix = this.queueKeys.find((key) => jobId.startsWith(`${streamQueueKey(key)}/`));

		if (
			!prefix ||
			!/^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9]+-[0-9]+)$/.test(
				jobId.slice(streamQueueKey(prefix).length + 1),
			)
		) {
			throw new Error('Replay identity does not belong to this Streams namespace');
		}

		await this.admit(job, payload, jobId, options?.handoff);
	}
	/** A failed job is replayed under its recorded logical ID. */
	async retryFailedJob<TPayload extends object>(
		job: Job<TPayload>,
		record: FailedJobRecord,
	): Promise<boolean> {
		if (this.registry.resolveName(job) !== record.job_name) {
			throw new Error('Replay job does not match the failed-job record.');
		}

		// A record's payload is checked again on admission, like every dispatched payload.
		const recorded: Job = job;

		const options = record.handoff == null ? undefined : { handoff: record.handoff };

		await this.replay(recorded, record.payload, record.job_id, options);

		return true;
	}
	private async admit<TPayload extends object>(
		job: Job<TPayload>,
		payload: TPayload,
		replayId?: string,
		handoff?: string,
		allowDeferral = false,
	): Promise<void> {
		const name = this.registry.requireName(job);

		// The worker admits exactly this form; anything JSON would drop or change is refused here.
		const snapshot = snapshotQueuePayload(payload);

		if (replayId === undefined && handoff === undefined) {
			handoff = this.captureIdentity?.(name, snapshot);
		}

		const key = queueKeyForPriority(job.priority, this.queueKeys);

		const traceparent = currentTraceparent();

		const envelope = serializeQueueJobEnvelope({
			name,
			payload: snapshot,
			attempts: 0,
			...(traceparent === undefined ? {} : { traceparent }),
			...(handoff === undefined ? {} : { handoff }),
			jobId: replayId ?? createQueueJobId(key),
		});

		const publish = async () => {
			await this.command(async (client) => {
				const id = await client.send('XADD', [streamQueueKey(key), '*', 'payload', envelope]);

				// Any other reply does not say that the message is stored.
				if (typeof id !== 'string' || !/^\d+-\d+$/.test(id)) {
					throw new Error('Invalid Redis stream entry response');
				}
			});
		};

		if (!allowDeferral || !this.defer?.(publish)) {
			await publish();
		}
	}
}

// Internal protocol helpers, not exported as a package subpath.
export { RedisStreamsQueue };
