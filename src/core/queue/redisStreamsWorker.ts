import { RedisClient } from 'bun';

import { databaseUnavailable } from '../database/errors';
import { appLogger } from '../logging/logger';
import { failureDiagnostics } from '../logging/transportErrorCodes';
import { runLeaseHeartbeat } from '../runtime/leaseHeartbeat';
import { runWithTraceparent } from '../tracing/traceContext';

import type { JobRegistry } from './jobRegistry';
import { admitQueueMessage, runQueueJob } from './jobRunner';
import {
	DEFAULT_QUEUE_COMMAND_TIMEOUT_MS,
	DEFAULT_QUEUE_RETRY_POLICY,
	DEFAULT_QUEUE_VISIBILITY_MS,
	type QueueRetryPolicy,
	readQueueVisibilityMs,
	snapshotQueueConcurrency,
	snapshotQueueRetryPolicy,
} from './queueConfig';
import type { QueueQuarantineReason } from './queueQuarantine';
import type { QueueServices } from './queueServices';
import { redisConnectionClosed } from './redisCodes';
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
import type { CountedStreamReservation } from './redisStreamsProtocol';

const FAILURE_STORAGE_DELIVERY_LIMIT = 5;

const CONNECTION_WARNING_INTERVAL_MS = 30_000;

const RECOVERY_PAUSE_MS = 250;

function isRedisConnectionClosed(error: unknown): boolean {
	return (
		error !== null &&
		typeof error === 'object' &&
		'code' in error &&
		error.code === redisConnectionClosed
	);
}

/** Redis was flushed or replaced, or the consumer group removed. */
function isGroupMissing(error: unknown): boolean {
	return error instanceof Error && error.message.includes('NOGROUP');
}

type StreamWorkerServices = Pick<QueueServices, 'admit' | 'recordFailure' | 'runAttempt'> &
	Partial<Pick<QueueServices, 'assertStorageReady'>>;

/**
 * How long a reply that is past its limit still has. A job that keeps the event loop busy lets the
 * limit pass before the connection is read, and this gives it the turn to read it.
 */
const LATE_REPLY_GRACE_MS = 50;

/**
 * A connection that closes itself when a reply is later than `timeoutMs`, so a lost reply ends
 * like a lost connection. The worker sends no blocking command.
 */
function openClient(url: string, timeoutMs: number): RedisClient {
	const client = new RedisClient(url, { autoReconnect: false });

	client.send = async (command, args) => {
		let expiry = setTimeout(() => {
			expiry = setTimeout(() => client.close(), LATE_REPLY_GRACE_MS);
		}, timeoutMs);

		try {
			return await RedisClient.prototype.send.call(client, command, args);
		} finally {
			clearTimeout(expiry);
		}
	};

	return client;
}

class RedisStreamsWorker {
	private readonly retryPolicy: QueueRetryPolicy;
	private client: RedisClient;
	private readonly owner = crypto.randomUUID();
	private readonly cursors = new Map<string, string>();
	private processing = false;
	private initialized = false;
	private storageReady = false;
	private running = false;
	private stopping = false;
	private closed = false;
	private runFailed = false;
	private redisUnavailable = false;
	private outageCount = 0;
	private lastOutageWarning?: number;
	private reportedOutage = false;
	private readonly active = new Set<AbortController>();
	constructor(
		private readonly redisUrl: string,
		private readonly failedJobs: StreamWorkerServices,
		private readonly registry: JobRegistry,
		private readonly timeoutSeconds = 5,
		private readonly queueKeys: readonly string[] = defaultQueueKeys(),
		retryPolicy: QueueRetryPolicy = DEFAULT_QUEUE_RETRY_POLICY,
		private readonly visibilityMs = DEFAULT_QUEUE_VISIBILITY_MS,
		private readonly concurrency = 1,
		private readonly commandTimeoutMs = DEFAULT_QUEUE_COMMAND_TIMEOUT_MS,
	) {
		this.queueKeys = Object.freeze([...queueKeys]);
		this.retryPolicy = snapshotQueueRetryPolicy(retryPolicy);
		snapshotQueueConcurrency(concurrency);
		readQueueVisibilityMs({ QUEUE_VISIBILITY_MS: String(this.visibilityMs) });
		this.client = openClient(redisUrl, commandTimeoutMs);
	}
	requestStop(): void {
		this.stopping = true;
	}
	isRunning(): boolean {
		return this.running;
	}
	/** Process-local observations for a worker's metrics collector or log exporter. */
	connectionMetrics(): { readonly outages: number; readonly unavailable: boolean } {
		return { outages: this.outageCount, unavailable: this.redisUnavailable };
	}
	private reportConnectionLoss(): void {
		if (this.redisUnavailable || this.closed) {
			return;
		}

		this.redisUnavailable = true;
		this.outageCount++;
		const now = performance.now();

		if (
			this.lastOutageWarning === undefined ||
			now - this.lastOutageWarning >= CONNECTION_WARNING_INTERVAL_MS
		) {
			this.reportedOutage = true;
			this.lastOutageWarning = now;
			appLogger.warn('Queue Redis connection lost', {
				code: redisConnectionClosed,
				strata_queue_worker_redis_outages_total: this.outageCount,
			});
		}
	}
	private reportConnectionRecovery(): void {
		if (!this.redisUnavailable || this.runFailed) {
			return;
		}

		this.redisUnavailable = false;

		if (this.reportedOutage) {
			this.reportedOutage = false;
			appLogger.warn('Queue Redis connection recovered', {
				strata_queue_worker_redis_outages_total: this.outageCount,
			});
		}
	}
	close(): void {
		this.stopping = true;
		this.closed = true;
		this.abortActive(new Error('Queue worker closed'));
		this.client.close();
	}
	private abortActive(reason: unknown): void {
		for (const controller of this.active) {
			controller.abort(reason);
		}
	}
	private async initialize(): Promise<void> {
		if (this.initialized) {
			return;
		}

		if (!this.storageReady) {
			await this.failedJobs.assertStorageReady?.();
			this.storageReady = true;
		}

		for (const key of this.queueKeys) {
			await ensureStreamGroup(this.client, key);
		}

		this.initialized = true;
	}
	async processNext(): Promise<boolean> {
		if (this.processing || this.running) {
			throw new Error('Queue worker already processing a job.');
		}

		this.processing = true;
		try {
			const next = await this.reserveNext(this.owner);

			if (!next) {
				return false;
			}

			await this.handle(next.key, next.reservation);

			return true;
		} finally {
			this.processing = false;
		}
	}
	private async reserveNext(
		owner: string,
	): Promise<{ key: string; reservation: CountedStreamReservation } | null> {
		if (this.stopping || this.runFailed) {
			return null;
		}

		await this.initialize();
		const deadline = performance.now() + this.timeoutSeconds * 1000;

		do {
			if (this.stopping || this.runFailed) {
				return null;
			}

			let polled: Awaited<ReturnType<typeof pollStreamPriorities>>;

			try {
				polled = await pollStreamPriorities(
					this.client,
					this.queueKeys,
					owner,
					this.queueKeys.map((key) => this.cursors.get(key) ?? '0-0'),
					this.visibilityMs,
				);
			} catch (error) {
				if (isGroupMissing(error)) {
					// The next call creates the group again.
					this.initialized = false;
					this.cursors.clear();
				}

				throw error;
			}

			this.reportConnectionRecovery();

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

				return this.stopping || this.runFailed
					? null
					: { key, reservation: polled.hit.reservation };
			}

			if (performance.now() >= deadline || this.stopping || this.runFailed) {
				return null;
			}

			await Bun.sleep(Math.min(100, Math.max(1, deadline - performance.now())));
		} while (!this.stopping && !this.runFailed);

		return null;
	}
	private async handle(key: string, reservation: CountedStreamReservation): Promise<void> {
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

		if (envelope.cancellable || envelope.deadlineAtMs !== undefined) {
			const verified = this.failedJobs.admit(envelope, {
				jobId: envelope.jobId,
				signal: new AbortController().signal,
				deadlineAtMs: envelope.deadlineAtMs,
				attempt: envelope.attempts + 1,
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

		// Named so failure logs can tell a cancellation from an expiry without the message.
		const cancellationError = Object.assign(new Error('Streams job cancelled'), {
			name: 'QueueJobCancelledError',
		});

		const deadlineError = Object.assign(new Error('Streams job deadline exceeded'), {
			name: 'QueueJobDeadlineError',
		});

		let cancellationRequested =
			controlKey !== undefined && (await readStreamCancellation(this.client, controlKey));

		const remainingMs =
			cancellationRequested || envelope.deadlineAtMs === undefined
				? undefined
				: envelope.deadlineAtMs - (await readStreamTime(this.client));

		if (this.closed || this.runFailed) {
			return;
		}

		const controller = new AbortController();

		this.active.add(controller);
		let acknowledge = false;

		let quarantine: QueueQuarantineReason | undefined;

		let released = false;

		let ownershipLost = false;

		let deadlineExpired = remainingMs !== undefined && remainingMs <= 0;

		let failureRecorded = false;

		let failureStorageUnavailable = false;

		// The job's code ran, but neither its failure nor its retry could be stored.
		let outcomeUnsettled = false;

		let controlledFailure: { error: unknown } | undefined;

		const loseOwnership = (error: unknown) => {
			ownershipLost = true;
			// A holder that gave the lease up never renews it again.
			void heartbeat.stop();
			controller.abort(error);
		};

		const stopDeadlineWatch =
			deadlineExpired || remainingMs === undefined || envelope.deadlineAtMs === undefined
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

		const heartbeat = runLeaseHeartbeat({
			leaseMs: this.visibilityMs,
			renew: async (purpose) => {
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
					return false;
				}

				if (
					purpose === 'heartbeat' &&
					controlKey &&
					(await readStreamCancellation(this.client, controlKey))
				) {
					cancellationRequested = true;
					controller.abort(cancellationError);
				}

				return true;
			},
			onLost: (loss) => {
				if (loss.reason !== 'failed') {
					loseOwnership(
						new Error(loss.reason === 'lost' ? 'Queue lease lost' : 'Queue lease expired'),
					);

					return;
				}

				loseOwnership(loss.error);

				if (isRedisConnectionClosed(loss.error)) {
					this.reportConnectionLoss();
				} else {
					appLogger.error('Queue lease renewal failed');
				}
			},
		});

		const jobId = envelope.jobId;

		// A paused event loop can outlive a lease even with a successful heartbeat
		// reply in flight. Serialize behind that reply and fence again in Redis.
		const fenceFailure = async () => {
			if (!ownershipLost && !this.closed && !this.runFailed) {
				if (!(await heartbeat.confirm())) {
					return false;
				}
			}

			return heartbeat.check() && !ownershipLost && !this.closed && !this.runFailed;
		};

		// Reclaims keep the same physical entry. A replay gets a new entry even
		// when the logical ID, payload and attempt count are identical.
		const recordFailure = async (input: Parameters<QueueServices['recordFailure']>[0]) => {
			try {
				return await this.failedJobs.recordFailure({
					...input,
					deliveryKey: new Bun.CryptoHasher('sha256')
						.update(JSON.stringify([streamQueueKey(key), reservation.id, jobId]))
						.digest('hex'),
				});
			} catch (error) {
				failureStorageUnavailable = true;
				appLogger.warn('Queue failure storage unavailable', {
					jobName: envelope.name,
					jobId,
					attempt: envelope.attempts + 1,
					...failureDiagnostics(error),
				});
				throw error;
			}
		};

		// Set once the job's own code runs. Every later outcome then counts towards the delivery
		// limit when it cannot be stored, so the handler never runs again without bound.
		let attemptStarted = false;

		const attempts = {
			runAttempt: (...[job, context, work]: Parameters<QueueServices['runAttempt']>) =>
				this.failedJobs.runAttempt(job, context, (scoped, execution) => {
					attemptStarted = true;

					return work(scoped, execution);
				}),
			recordFailure: async (input: Parameters<QueueServices['recordFailure']>[0]) => {
				await fenceFailure();
				heartbeat.check();
				controller.signal.throwIfAborted();

				return recordFailure(input);
			},
		};

		try {
			if (!cancellationRequested && !deadlineExpired) {
				try {
					await runWithTraceparent(envelope.traceparent, () =>
						runQueueJob(envelope, attempts, this.registry, {
							retryPolicy: this.retryPolicy,
							recordFactoryFailure: true,
							onAdmissionRejected: (reason) => {
								quarantine = reason;
							},
							context: {
								jobId,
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
								void heartbeat.stop();
							},
							onFailureRecorded: () => {
								acknowledge = true;
								failureRecorded = true;
							},
						}),
					);
					acknowledge = true;
				} catch (error) {
					if (
						!quarantine &&
						!failureRecorded &&
						!failureStorageUnavailable &&
						!controller.signal.aborted
					) {
						appLogger.error('Queue reservation could not settle', {
							jobName: envelope.name,
							jobId,
							attempt: envelope.attempts + 1,
							...failureDiagnostics(error),
						});
						outcomeUnsettled = attemptStarted;
					}
				}
			}

			// A terminal SQL write may take longer than a visibility window. Keep
			// renewing until it settles, including for jobs cancelled before execution.
			if (!quarantine && !ownershipLost && !released && !this.closed && !this.runFailed) {
				const cancelled =
					cancellationRequested ||
					(controlKey && (await readStreamCancellation(this.client, controlKey)));

				const expired =
					deadlineExpired ||
					(!cancelled &&
						envelope.deadlineAtMs !== undefined &&
						envelope.deadlineAtMs <= (await readStreamTime(this.client)));

				if (
					(cancelled || expired) &&
					!failureRecorded &&
					!failureStorageUnavailable &&
					(await fenceFailure()) &&
					heartbeat.check()
				) {
					const stopped = cancelled ? cancellationError : deadlineError;

					const failure = {
						jobName: envelope.name,
						jobId,
						attempt: envelope.attempts + 1,
					};

					let record: Awaited<ReturnType<typeof recordFailure>> | undefined;

					try {
						try {
							record = await recordFailure({
								jobName: envelope.name,
								jobId,
								...(envelope.handoff === undefined ? {} : { handoff: envelope.handoff }),
								payload: envelope.payload,
								exception: stopped.message,
							});
						} finally {
							appLogger.error('Queue job failed', {
								...failure,
								nextDelayMs: null,
								...(record ? { failedJobId: record.id } : {}),
								...failureDiagnostics(stopped),
							});
						}

						acknowledge = true;
					} catch (error) {
						if (reservation.deliveries < FAILURE_STORAGE_DELIVERY_LIMIT) {
							throw error;
						}

						controlledFailure = { error };
					}
				}
			}
		} finally {
			stopDeadlineWatch?.();
			await heartbeat.stop();
			heartbeat.check();
			this.active.delete(controller);
		}

		if (this.closed || this.runFailed) {
			ownershipLost = true;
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
			(failureStorageUnavailable || outcomeUnsettled) &&
			!ownershipLost &&
			reservation.deliveries >= FAILURE_STORAGE_DELIVERY_LIMIT
		) {
			const quarantined = await updateStreamReservation(
				this.client,
				key,
				reservation,
				{
					quarantine: 'QUEUE_FAILURE_STORAGE_UNAVAILABLE',
					minDeliveries: FAILURE_STORAGE_DELIVERY_LIMIT,
				},
				controlKey,
				this.visibilityMs,
			);

			if (quarantined) {
				return;
			}
		}

		if (controlledFailure) {
			throw controlledFailure.error;
		}

		if (acknowledge && !ownershipLost && !released && !this.closed && !this.runFailed) {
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
		if (this.running || this.processing) {
			throw new Error('Queue worker already running or processing a job.');
		}

		this.running = true;
		this.runFailed = false;
		const active = new Map<number, Promise<void>>();

		let releaseCapacity: (() => void) | undefined;

		const failures: unknown[] = [];

		let databaseLost = false;

		// A pending Redis poll must not delay cancellation of admitted siblings.
		const fail = (error: unknown) => {
			this.runFailed = true;
			failures.push(error);
			this.abortActive(error);

			if (isRedisConnectionClosed(error)) {
				this.reportConnectionLoss();
			} else if (isGroupMissing(error)) {
				appLogger.warn('Queue consumer group missing, recreating it', failureDiagnostics(error));
			}
		};

		try {
			while (true) {
				if (failures.length) {
					await Promise.all(active.values());
					// A new group reads its stream from the start. Settled entries are deleted, so
					// that repeats no finished job; an unfinished one is delivered again. The jobs
					// of this process end first. One still running in another process can run
					// beside its second delivery until its next lease renewal aborts it.
					const recoverable = failures.every(
						(failure) => isRedisConnectionClosed(failure) || isGroupMissing(failure),
					);

					if (!recoverable) {
						if (failures.length === 1) {
							throw failures[0];
						}

						throw new AggregateError(failures, 'Queue worker attempts failed.');
					}

					// Drain all old leases before a different connection can carry any mutation.
					this.client.close();

					if (this.stopping) {
						return;
					}

					await Bun.sleep(RECOVERY_PAUSE_MS);

					if (this.stopping) {
						return;
					}

					this.client = openClient(this.redisUrl, this.commandTimeoutMs);
					this.initialized = false;
					this.cursors.clear();
					this.runFailed = false;
					failures.length = 0;
					continue;
				}

				if (this.stopping) {
					await Promise.all(active.values());

					if (failures.length) {
						continue;
					}

					return;
				}

				if (databaseLost) {
					databaseLost = false;
					await Bun.sleep(RECOVERY_PAUSE_MS);
					continue;
				}

				if (active.size >= this.concurrency) {
					await new Promise<void>((resolve) => {
						releaseCapacity = resolve;
					});
					continue;
				}

				let slot = 0;

				while (active.has(slot)) {
					slot++;
				}

				try {
					// One poller preserves priority/cursor order; each live slot owns a distinct consumer.
					const next = await this.reserveNext(`${this.owner}:${slot}`);

					if (next) {
						const attempt = this.handle(next.key, next.reservation)
							.catch((error: unknown) => {
								// The message stays pending, so its failure is stored when it is delivered again.
								if (databaseUnavailable(error)) {
									databaseLost = true;
								} else {
									fail(error);
								}
							})
							.finally(() => {
								active.delete(slot);
								releaseCapacity?.();
								releaseCapacity = undefined;
							});

						active.set(slot, attempt);
					}
				} catch (error) {
					fail(error);
				}
			}
		} finally {
			await Promise.all(active.values());
			this.running = false;
			this.runFailed = false;
		}
	}
}

export { RedisStreamsWorker };
export type { StreamWorkerServices };
