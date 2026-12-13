import { RedisClient } from 'bun';

import { appLogger } from '../logging/logger';

import type { JobRegistry } from './jobRegistry';
import { admitQueueMessage, runQueueJob } from './jobRunner';
import {
	type QueueRetryPolicy,
	readQueueVisibilityMs,
	resolveQueueConfig,
	snapshotQueueRetryPolicy,
} from './queueConfig';
import type { QueueQuarantineReason } from './queueQuarantine';
import type { QueueServices } from './queueServices';
import { defaultQueueKeys } from './redisQueueKeys';
import {
	ensureStreamGroup,
	pollStreamPriorities,
	readStreamCancellation,
	readStreamTime,
	scheduleStreamRetry,
	streamControlKey,
	streamQueueKey,
	updateStreamReservation,
	watchStreamDeadline,
} from './redisStreamsProtocol';
import type { StreamReservation } from './redisStreamsProtocol';

class RedisStreamsWorker {
	private readonly retryPolicy: QueueRetryPolicy;
	private client: RedisClient;
	private readonly owner = crypto.randomUUID();
	private readonly cursors = new Map<string, string>();
	private processing = false;
	private initialized = false;
	private running = false;
	private stopping = false;
	private active?: AbortController;
	constructor(
		private readonly redisUrl: string,
		private readonly failedJobs: Pick<QueueServices, 'admit' | 'recordFailure' | 'runAttempt'>,
		private readonly registry: JobRegistry,
		private readonly timeoutSeconds = 5,
		private readonly queueKeys: readonly string[] = defaultQueueKeys(),
		retryPolicy: QueueRetryPolicy = resolveQueueConfig(),
		private readonly visibilityMs = readQueueVisibilityMs(),
	) {
		this.queueKeys = Object.freeze([...queueKeys]);
		this.retryPolicy = snapshotQueueRetryPolicy(retryPolicy);
		readQueueVisibilityMs({ QUEUE_VISIBILITY_MS: String(this.visibilityMs) });
		this.client = new RedisClient(redisUrl);
	}
	requestStop(): void {
		this.stopping = true;
	}
	isRunning(): boolean {
		return this.running;
	}
	close(): void {
		this.stopping = true;
		this.active?.abort(new Error('Queue worker closed'));
		this.client.close();
	}
	private async initialize(): Promise<void> {
		if (this.initialized) {
			return;
		}

		for (const key of this.queueKeys) {
			await ensureStreamGroup(this.client, key);
		}

		this.initialized = true;
	}
	async processNext(): Promise<boolean> {
		if (this.processing) {
			throw new Error('Queue worker already processing a job.');
		}

		this.processing = true;
		try {
			return await this.processOne();
		} finally {
			this.processing = false;
		}
	}
	private async processOne(): Promise<boolean> {
		if (this.stopping) {
			return false;
		}

		await this.initialize();
		const deadline = performance.now() + this.timeoutSeconds * 1000;

		do {
			if (this.stopping) {
				return false;
			}

			const polled = await pollStreamPriorities(
				this.client,
				this.queueKeys,
				this.owner,
				this.queueKeys.map((key) => this.cursors.get(key) ?? '0-0'),
				this.visibilityMs,
			);

			this.queueKeys.forEach((key, index) => {
				const cursor = polled.cursors[index];

				if (cursor) {
					this.cursors.set(key, cursor);
				}
			});

			if (polled.hit) {
				const key = this.queueKeys[polled.hit.index];

				if (!key) {
					throw new Error('Invalid Redis stream poll response');
				}

				await this.handle(key, polled.hit.reservation);

				return true;
			}

			if (performance.now() >= deadline || this.stopping) {
				return false;
			}

			await Bun.sleep(Math.min(100, Math.max(1, deadline - performance.now())));
		} while (!this.stopping);

		return false;
	}
	private async handle(key: string, reservation: StreamReservation): Promise<void> {
		const admission = admitQueueMessage(reservation.payload);

		if ('quarantine' in admission) {
			await updateStreamReservation(
				this.client,
				key,
				reservation,
				admission,
				undefined,
				this.visibilityMs,
			);

			return;
		}

		const { envelope } = admission;

		envelope.jobId ??= `${streamQueueKey(key)}/${reservation.id}`;

		if (envelope.cancellable || envelope.deadlineAtMs !== undefined) {
			const verified = this.failedJobs.admit(envelope, {
				jobId: envelope.jobId,
				signal: new AbortController().signal,
				deadlineAtMs: envelope.deadlineAtMs,
				attempt: (envelope.attempts ?? 0) + 1,
			});

			if ('quarantine' in verified) {
				await updateStreamReservation(
					this.client,
					key,
					reservation,
					verified,
					undefined,
					this.visibilityMs,
				);

				return;
			}
		}

		let controlKey: string | undefined;

		if (envelope.cancellable) {
			try {
				controlKey = streamControlKey(key, envelope.jobId);
			} catch {
				await updateStreamReservation(
					this.client,
					key,
					reservation,
					{ quarantine: 'QUEUE_CONTROL_INVALID' },
					undefined,
					this.visibilityMs,
				);

				return;
			}
		}

		const cancellationError = new Error('Streams job cancelled');

		if (controlKey && (await readStreamCancellation(this.client, controlKey))) {
			await this.failedJobs.recordFailure({
				jobName: envelope.name,
				jobId: envelope.jobId,
				...(envelope.handoff === undefined ? {} : { handoff: envelope.handoff }),
				payload: envelope.payload,
				exception: cancellationError.message,
			});
			await updateStreamReservation(
				this.client,
				key,
				reservation,
				'ack',
				controlKey,
				this.visibilityMs,
			);

			return;
		}

		const remainingMs =
			envelope.deadlineAtMs === undefined
				? undefined
				: envelope.deadlineAtMs - (await readStreamTime(this.client));

		const deadlineError = new Error('Streams job deadline exceeded');

		if (remainingMs !== undefined && remainingMs <= 0) {
			await this.failedJobs.recordFailure({
				jobName: envelope.name,
				jobId: envelope.jobId,
				...(envelope.handoff === undefined ? {} : { handoff: envelope.handoff }),
				payload: envelope.payload,
				exception: deadlineError.message,
			});
			await updateStreamReservation(
				this.client,
				key,
				reservation,
				'ack',
				controlKey,
				this.visibilityMs,
			);

			return;
		}

		const controller = new AbortController();

		this.active = controller;
		let acknowledge = false;

		let quarantine: QueueQuarantineReason | undefined;

		let released = false;

		let ownershipLost = false;

		let renewal: Promise<void> | undefined;

		let deadlineExpired = false;

		let cancellationRequested = false;

		let failureRecorded = false;

		const loseOwnership = (error: unknown) => {
			ownershipLost = true;
			controller.abort(error);
		};

		const stopDeadlineWatch =
			remainingMs === undefined || envelope.deadlineAtMs === undefined
				? undefined
				: watchStreamDeadline(
						this.client,
						envelope.deadlineAtMs,
						remainingMs,
						() => {
							deadlineExpired = true;
							controller.abort(deadlineError);
						},
						loseOwnership,
					);

		const heartbeat = setInterval(
			() => {
				if (renewal || ownershipLost || released) {
					return;
				}

				renewal = (async () => {
					try {
						if (
							!(await updateStreamReservation(
								this.client,
								key,
								reservation,
								'renew',
								controlKey,
								this.visibilityMs,
							))
						) {
							loseOwnership(new Error('Queue lease lost'));
						} else if (controlKey && (await readStreamCancellation(this.client, controlKey))) {
							cancellationRequested = true;
							controller.abort(cancellationError);
						}
					} catch (error) {
						loseOwnership(error);
						appLogger.error('Queue lease renewal failed', { error });
					}
				})().finally(() => {
					renewal = undefined;
				});
			},
			Math.max(1, Math.floor(this.visibilityMs / 3)),
		);

		try {
			await runQueueJob(envelope, this.failedJobs, this.registry, {
				retryPolicy: this.retryPolicy,
				recordFactoryFailure: true,
				onAdmissionRejected: (reason) => {
					quarantine = reason;
				},
				context: {
					jobId: envelope.jobId,
					signal: controller.signal,
					deadlineAtMs: envelope.deadlineAtMs,
				},
				deferRetry: async (next, delayMs) => {
					controller.signal.throwIfAborted();
					await scheduleStreamRetry(
						this.client,
						key,
						reservation,
						next,
						delayMs,
						this.visibilityMs,
					);
					released = true;
				},
				onFailureRecorded: () => {
					acknowledge = true;
					failureRecorded = true;
				},
			});
			acknowledge = true;
		} catch (error) {
			if (!quarantine) {
				appLogger.error('Queue job failed', { error });
			}
		} finally {
			stopDeadlineWatch?.();
			clearInterval(heartbeat);
			await renewal;
			this.active = undefined;
		}

		if (quarantine && !ownershipLost && !released) {
			await updateStreamReservation(
				this.client,
				key,
				reservation,
				{ quarantine },
				controlKey,
				this.visibilityMs,
			);

			return;
		}

		if (
			!ownershipLost &&
			!released &&
			controlKey &&
			(cancellationRequested || (await readStreamCancellation(this.client, controlKey)))
		) {
			if (!failureRecorded) {
				await this.failedJobs.recordFailure({
					jobName: envelope.name,
					jobId: envelope.jobId,
					...(envelope.handoff === undefined ? {} : { handoff: envelope.handoff }),
					payload: envelope.payload,
					exception: cancellationError.message,
				});
			}

			failureRecorded = true;
			acknowledge = true;
		}

		if (
			!ownershipLost &&
			!released &&
			envelope.deadlineAtMs !== undefined &&
			(deadlineExpired || envelope.deadlineAtMs <= (await readStreamTime(this.client)))
		) {
			if (!failureRecorded) {
				await this.failedJobs.recordFailure({
					jobName: envelope.name,
					jobId: envelope.jobId,
					...(envelope.handoff === undefined ? {} : { handoff: envelope.handoff }),
					payload: envelope.payload,
					exception: deadlineError.message,
				});
			}

			acknowledge = true;
		}

		if (acknowledge && !ownershipLost && !released) {
			await updateStreamReservation(
				this.client,
				key,
				reservation,
				'ack',
				controlKey,
				this.visibilityMs,
			);
		}
	}
	async run(): Promise<void> {
		this.running = true;
		try {
			while (!this.stopping) {
				try {
					await this.processNext();
				} catch (error) {
					if (!(
						error &&
						typeof error === 'object' &&
						'code' in error &&
						error.code === 'ERR_REDIS_CONNECTION_CLOSED'
					)) {
						throw error;
					}

					// Never replay an uncertain Redis mutation. Pending reservations/retries
					// remain authoritative and are recovered through the normal protocol.
					this.client.close();
					await Bun.sleep(250);

					if (this.stopping) {
						return;
					}

					this.client = new RedisClient(this.redisUrl);
					this.initialized = false;
					this.cursors.clear();
				}
			}
		} finally {
			this.running = false;
		}
	}
}

export { RedisStreamsWorker };
