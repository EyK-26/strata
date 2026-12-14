import { RedisClient } from 'bun';

import { currentTraceparent } from '../tracing/traceContext';

import type { Job, Queue, QueueDispatchOptions } from './index';
import type { JobRegistry } from './jobRegistry';
import { createQueueJobId, defaultQueueKeys, queueKeyForPriority } from './redisQueueKeys';
import {
	cancelStreamJob,
	MAX_TIMER_MS,
	readStreamTime,
	streamControlKey,
	streamQueueKey,
} from './redisStreamsProtocol';
import type { StreamsEnqueueOptions } from './redisStreamsProtocol';
import { ENQUEUE_CONTROLLED } from './redisStreamsScripts.ts';

class RedisStreamsQueue implements Queue {
	private readonly client: RedisClient;
	constructor(
		redisUrl: string,
		private readonly registry: JobRegistry,
		private readonly queueKeys: readonly [string, string, string] = defaultQueueKeys(),
		private readonly defer?: (work: () => Promise<void>) => boolean,
	) {
		this.queueKeys = Object.freeze([...queueKeys]);
		this.client = new RedisClient(redisUrl);
	}
	close(): void {
		this.client.close();
	}
	async dispatch<TPayload extends object>(
		job: Job<TPayload>,
		payload: TPayload,
		options?: QueueDispatchOptions,
	): Promise<void> {
		await this.admit(job, payload, {}, undefined, options?.handoff, options?.immediate !== true);
	}
	async enqueue<TPayload extends object>(
		job: Job<TPayload>,
		payload: TPayload,
		options: StreamsEnqueueOptions = {},
	): Promise<string> {
		return this.admit(job, payload, options);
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

		await this.admit(job, payload, {}, jobId, options?.handoff);
	}
	private async admit<TPayload extends object>(
		job: Job<TPayload>,
		payload: TPayload,
		options: StreamsEnqueueOptions,
		replayId?: string,
		handoff?: string,
		allowDeferral = false,
	): Promise<string> {
		if (options.cancellable !== undefined && typeof options.cancellable !== 'boolean') {
			throw new Error('cancellable must be a boolean');
		}

		if (
			options.timeoutMs !== undefined &&
			(!Number.isSafeInteger(options.timeoutMs) ||
				options.timeoutMs <= 0 ||
				options.timeoutMs > MAX_TIMER_MS)
		) {
			throw new Error('Streams timeoutMs must be an integer between 1 and 2147483647');
		}

		const name = this.registry.requireName(job);

		const key = queueKeyForPriority(job.priority, this.queueKeys);

		const jobId = replayId ?? createQueueJobId(key);

		const traceparent = currentTraceparent();

		const deadlineAtMs =
			options.timeoutMs === undefined
				? undefined
				: (await readStreamTime(this.client)) + options.timeoutMs;

		const envelope = JSON.stringify({
			name,
			payload,
			attempts: 0,
			...(traceparent === undefined ? {} : { traceparent }),
			...(handoff === undefined ? {} : { handoff }),
			jobId,
			deadlineAtMs,
			...(options.cancellable ? { cancellable: true } : {}),
		});

		if (options.cancellable) {
			await this.client.send('EVAL', [
				ENQUEUE_CONTROLLED,
				'2',
				streamQueueKey(key),
				streamControlKey(key, jobId),
				envelope,
			]);
		} else {
			const publish = async () => {
				await this.client.send('XADD', [streamQueueKey(key), '*', 'payload', envelope]);
			};

			if (!allowDeferral || !this.defer?.(publish)) {
				await publish();
			}
		}

		return jobId;
	}
	async cancel(jobId: string): Promise<boolean> {
		const key = this.queueKeys.find((key) => jobId.startsWith(`${streamQueueKey(key)}/`));

		if (!key) {
			throw new Error('Invalid cancellable Streams job ID');
		}

		return cancelStreamJob(this.client, key, jobId);
	}
}

// Internal protocol helpers, not exported as a package subpath.
export type { StreamReservation, StreamsEnqueueOptions } from './redisStreamsProtocol';
export {
	cancelStreamJob,
	ensureStreamGroup,
	pollStreamPriorities,
	promoteStreamRetries,
	readStreamCancellation,
	readStreamEntry,
	readStreamQueueDepth,
	readStreamTime,
	reserveStreamJob,
	STREAM_GROUP,
	scheduleStreamRetry,
	streamControlKey,
	streamDeadLetterKey,
	streamQueueKey,
	streamRetryKey,
	updateStreamReservation,
	watchStreamDeadline,
} from './redisStreamsProtocol';
export { RedisStreamsWorker } from './redisStreamsWorker';
export { RedisStreamsQueue };
