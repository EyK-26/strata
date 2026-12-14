import { RedisClient } from 'bun';

import { appLogger } from '../logging/logger';
import { runWithTraceparent } from '../tracing/traceContext';

import type { JobRegistry } from './jobRegistry';
import { admitQueueMessage, runQueueJob } from './jobRunner';
import {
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
	private closed = false;
	private runFailed = false;
	private readonly active = new Set<AbortController>();
	constructor(
		private readonly redisUrl: string,
		private readonly failedJobs: Pick<QueueServices, 'admit' | 'recordFailure' | 'runAttempt'>,
		private readonly registry: JobRegistry,
		private readonly timeoutSeconds = 5,
		private readonly queueKeys: readonly string[] = defaultQueueKeys(),
		retryPolicy: QueueRetryPolicy = DEFAULT_QUEUE_RETRY_POLICY,
		private readonly visibilityMs = DEFAULT_QUEUE_VISIBILITY_MS,
		private readonly concurrency = 1,
	) {
		this.queueKeys = Object.freeze([...queueKeys]);
		this.retryPolicy = snapshotQueueRetryPolicy(retryPolicy);
		snapshotQueueConcurrency(concurrency);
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
	): Promise<{ key: string; reservation: StreamReservation } | null> {
		if (this.stopping || this.runFailed) {
			return null;
		}

		await this.initialize();
		const deadline = performance.now() + this.timeoutSeconds * 1000;

		do {
			if (this.stopping || this.runFailed) {
				return null;
			}

			const polled = await pollStreamPriorities(
				this.client,
				this.queueKeys,
				owner,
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

		const deadlineError = new Error('Streams job deadline exceeded');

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

		let renewal: Promise<void> | undefined;

		let deadlineExpired = remainingMs !== undefined && remainingMs <= 0;

		let failureRecorded = false;

		const loseOwnership = (error: unknown) => {
			ownershipLost = true;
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

		const renew = async (checkCancellation: boolean) => {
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
				} else if (
					checkCancellation &&
					controlKey &&
					(await readStreamCancellation(this.client, controlKey))
				) {
					cancellationRequested = true;
					controller.abort(cancellationError);
				}
			} catch (error) {
				loseOwnership(error);
				appLogger.error('Queue lease renewal failed', { error });
			} finally {
				renewal = undefined;
			}
		};

		const heartbeat = setInterval(
			() => {
				if (renewal || ownershipLost || released) {
					return;
				}

				renewal = renew(true);
			},
			Math.max(1, Math.floor(this.visibilityMs / 3)),
		);

		const jobId = envelope.jobId;

		// A paused event loop can outlive a lease even with a successful heartbeat
		// reply in flight. Serialize behind that reply and fence again in Redis.
		const fenceFailure = async () => {
			await renewal;

			if (!ownershipLost && !this.closed && !this.runFailed) {
				renewal = renew(false);
				await renewal;
			}

			return !ownershipLost && !this.closed && !this.runFailed;
		};

		// Reclaims keep the same physical entry. A replay gets a new entry even
		// when the logical ID, payload and attempt count are identical.
		const recordFailure = (input: Parameters<QueueServices['recordFailure']>[0]) =>
			this.failedJobs.recordFailure({
				...input,
				deliveryKey: new Bun.CryptoHasher('sha256')
					.update(JSON.stringify([streamQueueKey(key), reservation.id, jobId]))
					.digest('hex'),
			});

		const attempts = {
			runAttempt: this.failedJobs.runAttempt.bind(this.failedJobs),
			recordFailure: async (input: Parameters<QueueServices['recordFailure']>[0]) => {
				await fenceFailure();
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
							},
							onFailureRecorded: () => {
								acknowledge = true;
								failureRecorded = true;
							},
						}),
					);
					acknowledge = true;
				} catch (error) {
					if (!quarantine) {
						appLogger.error('Queue job failed', { error });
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

				if ((cancelled || expired) && !failureRecorded && (await fenceFailure())) {
					await recordFailure({
						jobName: envelope.name,
						jobId,
						...(envelope.handoff === undefined ? {} : { handoff: envelope.handoff }),
						payload: envelope.payload,
						exception: cancelled ? cancellationError.message : deadlineError.message,
					});
					acknowledge = true;
				}
			}
		} finally {
			stopDeadlineWatch?.();
			clearInterval(heartbeat);
			await renewal;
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

		// A pending Redis poll must not delay cancellation of admitted siblings.
		const fail = (error: unknown) => {
			this.runFailed = true;
			failures.push(error);
			this.abortActive(error);
		};

		try {
			while (true) {
				if (failures.length) {
					await Promise.all(active.values());
					const closed = failures.every(
						(error) =>
							error !== null &&
							typeof error === 'object' &&
							'code' in error &&
							error.code === redisConnectionClosed,
					);

					if (!closed) {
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

					await Bun.sleep(250);

					if (this.stopping) {
						return;
					}

					this.client = new RedisClient(this.redisUrl);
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
							.catch(fail)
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
