import { RedisClient } from 'bun';

import { appLogger } from '../logging/logger';
import { failureDiagnostics } from '../logging/transportErrorCodes';
import { runLeaseHeartbeat } from '../runtime/leaseHeartbeat';
import { runWithTraceparent } from '../tracing/traceContext';

import { parseQueueJobEnvelope, type QueueJobEnvelope } from './jobEnvelope';
import type { JobRegistry } from './jobRegistry';
import { attemptFields, recordQueueFailure, runQueueAttempt } from './jobRunner';
import {
	DEFAULT_QUEUE_COMMAND_TIMEOUT_MS,
	DEFAULT_QUEUE_RETRY_POLICY,
	DEFAULT_QUEUE_VISIBILITY_MS,
	type QueueRetryPolicy,
	readQueueVisibilityMs,
	snapshotQueueConcurrency,
	snapshotQueueRetryPolicy,
} from './queueConfig';
import type { QueueQuarantineReason, QueueReservationAction } from './queueQuarantine';
import type { QueueServices } from './queueServices';
import { redisConnectionClosed } from './redisCodes';
import { defaultQueueKeys, streamDeliveryKey } from './redisQueueKeys';
import {
	ensureStreamGroup,
	pollStreamPriorities,
	scheduleStreamRetry,
	updateStreamReservation,
} from './redisStreamsProtocol';
import type { CountedStreamReservation } from './redisStreamsProtocol';

const FAILURE_STORAGE_DELIVERY_LIMIT = 5;

/** How many visibility windows a job without a time limit runs before the log names it. */
const LONG_RUNNING_VISIBILITY_WINDOWS = 10;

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

/**
 * What is to happen to a message once its attempt is over. `finished` deletes it. `unstarted`
 * delivers it again without counting this delivery, because the job did not run. `pending` leaves
 * it alone: its next attempt has already replaced it, or the worker no longer holds it.
 * `unstored` delivers it again too, but only up to the delivery limit, because the job's code may
 * have run and what came of it could not be stored.
 */
type Settlement =
	| 'finished'
	| 'unstarted'
	| 'pending'
	| 'unstored'
	| { readonly quarantine: QueueQuarantineReason };

/** A reservation whose lease a heartbeat keeps. */
interface HeldLease {
	readonly key: string;
	readonly reservation: CountedStreamReservation;
	/** Aborts when the lease is lost, the worker closes or a sibling's failure ends the run. */
	readonly signal: AbortSignal;
	/**
	 * Throws unless the lease is still held. A paused event loop can outlive a lease even with a
	 * successful renewal reply in flight, so this waits for that reply and asks Redis once more.
	 */
	confirm(): Promise<void>;
	/** Ends the heartbeat; `signal` then tells whether the lease was held to the end. */
	release(): Promise<void>;
}

type StreamWorkerServices = Pick<QueueServices, 'recordFailure' | 'runAttempt'> &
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
		private readonly services: StreamWorkerServices,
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
			await this.services.assertStorageReady?.();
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

			return next !== null && (await this.handle(next.key, next.reservation));
		} finally {
			this.processing = false;
		}
	}
	/** No further job may start: the worker stops, or something failed and the run is to recover. */
	private get halted(): boolean {
		return this.stopping || this.runFailed;
	}
	private async reserveNext(
		owner: string,
	): Promise<{ key: string; reservation: CountedStreamReservation } | null> {
		if (this.halted) {
			return null;
		}

		await this.initialize();
		const deadline = performance.now() + this.timeoutSeconds * 1000;

		do {
			if (this.halted) {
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

				return { key, reservation: polled.hit.reservation };
			}

			if (performance.now() >= deadline || this.halted) {
				return null;
			}

			await Bun.sleep(Math.min(100, Math.max(1, deadline - performance.now())));
		} while (!this.halted);

		return null;
	}
	/**
	 * Runs the job of one reservation and settles its message at most once. A worker that halted
	 * while Redis answered gives the job back instead, and says so with false.
	 */
	private async handle(key: string, reservation: CountedStreamReservation): Promise<boolean> {
		if (this.halted) {
			await this.uncount(key, reservation);

			return false;
		}

		const stored = parseQueueJobEnvelope(reservation.payload);

		if (!stored) {
			await this.settle(key, reservation, { quarantine: 'QUEUE_ENVELOPE_INVALID' });

			return true;
		}

		// An earlier delivery that still counts was an attempt that its worker did not settle.
		const envelope = { ...stored, attempts: stored.attempts + reservation.deliveries - 1 };

		const lease = this.hold(key, reservation);

		let settlement: Settlement;

		try {
			settlement = await runWithTraceparent(envelope.traceparent, () =>
				this.attempt(lease, envelope),
			);
		} finally {
			await lease.release();
		}

		if (settlement === 'unstarted') {
			await this.uncount(key, reservation);
		} else if (!lease.signal.aborted) {
			await this.settle(key, reservation, settlement);
		}

		return true;
	}
	/**
	 * Takes back a delivery whose job never started, so that it uses up none of the job's attempts.
	 * Redis can be out of reach here, which the next poll reports; the delivery then counts.
	 */
	private async uncount(key: string, reservation: CountedStreamReservation): Promise<void> {
		await this.update(key, reservation, 'uncount').catch(() => false);
	}
	/** Renews the lease of a reservation until it is released. */
	private hold(key: string, reservation: CountedStreamReservation): HeldLease {
		const ownership = new AbortController();

		const { signal } = ownership;

		this.active.add(ownership);
		const heartbeat = runLeaseHeartbeat({
			leaseMs: this.visibilityMs,
			renew: () => this.update(key, reservation, 'renew'),
			onLost: (loss) => {
				// A holder that gave the lease up never renews it again.
				void heartbeat.stop();

				if (loss.reason !== 'failed') {
					ownership.abort(
						new Error(loss.reason === 'lost' ? 'Queue lease lost' : 'Queue lease expired'),
					);

					return;
				}

				ownership.abort(loss.error);

				if (isRedisConnectionClosed(loss.error)) {
					this.reportConnectionLoss();
				} else {
					appLogger.error('Queue lease renewal failed');
				}
			},
		});

		return {
			key,
			reservation,
			signal,
			async confirm() {
				signal.throwIfAborted();
				await heartbeat.confirm();
				heartbeat.check();
				signal.throwIfAborted();
			},
			release: async () => {
				await heartbeat.stop();
				heartbeat.check();
				this.active.delete(ownership);
			},
		};
	}
	/** Runs one attempt and stores what it leaves behind: the next attempt or the failed job. */
	private async attempt(lease: HeldLease, envelope: QueueJobEnvelope): Promise<Settlement> {
		const { key, reservation, signal } = lease;

		let unsettled: Settlement = 'unstarted';

		try {
			const outcome = await runQueueAttempt(envelope, this.services, this.registry, {
				retryPolicy: this.retryPolicy,
				signal,
				interrupted: reservation.deliveries > 1,
				onStart: () => {
					unsettled = 'pending';
				},
				longRunningMs: this.visibilityMs * LONG_RUNNING_VISIBILITY_WINDOWS,
			});

			// The attempt was made. Were the message delivered without bound, so would the job run.
			unsettled = 'unstored';

			switch (outcome.kind) {
				case 'completed':
					return 'finished';
				case 'refused':
					return { quarantine: outcome.quarantine };
				case 'retry':
					await scheduleStreamRetry(
						this.client,
						key,
						reservation,
						outcome.envelope,
						outcome.delayMs,
						this.visibilityMs,
					);

					return 'pending';
				case 'failed':
					await lease.confirm();
					await recordQueueFailure(outcome.failure, (failure) =>
						this.services.recordFailure({
							...failure,
							deliveryKey: streamDeliveryKey(key, reservation.id, envelope.jobId),
						}),
					);

					return 'finished';
			}
		} catch (error) {
			if (!signal.aborted) {
				appLogger.error('Queue reservation could not settle', {
					...attemptFields(envelope),
					...failureDiagnostics(error),
				});
			}

			return unsettled;
		}
	}
	private async settle(
		key: string,
		reservation: CountedStreamReservation,
		settlement: Exclude<Settlement, 'unstarted'>,
	): Promise<void> {
		if (settlement === 'finished') {
			await this.update(key, reservation, 'ack');
		} else if (settlement === 'unstored') {
			if (reservation.deliveries >= FAILURE_STORAGE_DELIVERY_LIMIT) {
				await this.quarantine(key, reservation, {
					quarantine: 'QUEUE_FAILURE_STORAGE_UNAVAILABLE',
					minDeliveries: FAILURE_STORAGE_DELIVERY_LIMIT,
				});
			}
		} else if (settlement !== 'pending') {
			await this.quarantine(key, reservation, settlement);
		}
	}
	private async quarantine(
		key: string,
		reservation: CountedStreamReservation,
		action: Exclude<QueueReservationAction, string>,
	): Promise<void> {
		if (await this.update(key, reservation, action)) {
			appLogger.warn('Queue message quarantined', {
				queue: key,
				entryId: reservation.id,
				reason: action.quarantine,
			});
		}
	}
	/** Changes a reservation this worker still holds; false once another worker holds it. */
	private update(
		key: string,
		reservation: CountedStreamReservation,
		action: QueueReservationAction,
	): Promise<boolean> {
		return updateStreamReservation(this.client, key, reservation, action, this.visibilityMs);
	}
	/** Works until `requestStop`, over lost Redis connections and lost consumer groups. */
	async run(): Promise<void> {
		if (this.running || this.processing) {
			throw new Error('Queue worker already running or processing a job.');
		}

		this.running = true;

		try {
			while (!this.stopping) {
				const failures = await this.serve();

				// A new group reads its stream from the start. Settled entries are deleted, so
				// that repeats no finished job; an unfinished one is delivered again. The jobs
				// of this process have ended. One still running in another process can run
				// beside its second delivery until its next lease renewal aborts it.
				if (
					!failures.every((failure) => isRedisConnectionClosed(failure) || isGroupMissing(failure))
				) {
					throw failures.length === 1
						? failures[0]
						: new AggregateError(failures, 'Queue worker attempts failed.');
				}

				if (failures.length) {
					await this.reconnect();
				}
			}
		} finally {
			this.running = false;
			this.runFailed = false;
		}
	}
	/** Leaves the failed connection behind, unless the worker stops meanwhile. */
	private async reconnect(): Promise<void> {
		this.client.close();

		if (!this.stopping) {
			await Bun.sleep(RECOVERY_PAUSE_MS);
		}

		if (!this.stopping) {
			this.client = openClient(this.redisUrl, this.commandTimeoutMs);
			this.initialized = false;
			this.cursors.clear();
			this.runFailed = false;
		}
	}
	/**
	 * Fills every free slot with the next job until the worker stops or something fails, then
	 * waits for the jobs that still run. Returns the failures.
	 */
	private async serve(): Promise<unknown[]> {
		const attempts = new Map<number, Promise<unknown>>();

		const failures: unknown[] = [];

		let releaseCapacity: (() => void) | undefined;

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

		while (!this.halted) {
			if (attempts.size >= this.concurrency) {
				await new Promise<void>((resolve) => {
					releaseCapacity = resolve;
				});
				continue;
			}

			let slot = 0;

			while (attempts.has(slot)) {
				slot++;
			}

			try {
				// One poller preserves priority/cursor order; each live slot owns a distinct consumer.
				const next = await this.reserveNext(`${this.owner}:${slot}`);

				if (next) {
					const attempt = this.handle(next.key, next.reservation)
						.catch(fail)
						.finally(() => {
							attempts.delete(slot);
							releaseCapacity?.();
							releaseCapacity = undefined;
						});

					attempts.set(slot, attempt);
				}
			} catch (error) {
				fail(error);
			}
		}

		await Promise.all(attempts.values());

		return failures;
	}
}

export { RedisStreamsWorker };
export type { StreamWorkerServices };
