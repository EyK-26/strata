import type { ExecutionOptions } from '../../contracts/application';
import type { SelectedSession } from '../../contracts/persistence';
import { databaseUnavailable } from '../../database/errors';
import { assertOwnedSession, runSelectedModelSession } from '../../database/ormInternal';
import { appLogger } from '../../logging/logger';
import { failureDiagnostics } from '../../logging/transportErrorCodes';
import { ApplicationStateError } from '../../runtime/application';
import { type LeaseHeartbeat, runLeaseHeartbeat } from '../../runtime/leaseHeartbeat';
import { runWithTraceparent } from '../../tracing/traceContext';
import {
	runWithWorkspace,
	snapshotWorkspaceContext,
	type WorkspaceContext,
	workspaceContext,
} from '../../workspace/workspaceContext';

import {
	type DeliveryFailure,
	deliveryFailure,
	PermanentOutboxFailure,
	permanentOutboxFailure,
} from './diagnostics';
import type { OutboxContext } from './outboxContext';
import { DATABASE_NOW, positiveInteger, rejected, retryable, sql } from './support';
import type { ClaimedRow, DurableEvent, DurableListener } from './types';
import { unregisteredDeliveries } from './unregisteredDeliveries';

/** A leased delivery and the listener that is to handle it. */
type Claim = ClaimedRow & { readonly listener: DurableListener };

const deliveryFields = (claim: ClaimedRow) => ({
	eventId: claim.id,
	listener: claim.listener_name,
	attempt: claim.attempts,
	maxAttempts: Number(claim.max_attempts),
});

const EXHAUSTED = deliveryFailure('attempts_exhausted');

/**
 * Reads one delivery of an event that a listener of this worker is registered for. The comparison
 * of the event's name is in a CASE because PostgreSQL expects a bare one to hold for hardly any
 * row, and then sorts all that are due instead of taking the first from the index.
 */
const claimable = (condition: string, order: string) => `
	SELECT event_id, listener_name, attempts >= max_attempts AS exhausted FROM strata_outbox_delivery
	WHERE ${condition} AND listener_name = ANY($1::text[])
		AND CASE WHEN (SELECT name FROM strata_outbox_event WHERE id = event_id)
			= ($2::text[])[array_position($1::text[], listener_name::text)] THEN TRUE ELSE FALSE END
	ORDER BY ${order}, event_id, listener_name LIMIT 1 FOR UPDATE SKIP LOCKED`;

/**
 * Leases one delivery, or fails it when its attempts are used up. An expired lease comes first, so
 * that a constant stream of new events cannot hold up a recovery.
 */
const CLAIM_NEXT = `
WITH clock AS (
	SELECT ${DATABASE_NOW} AS now_ms
), expired AS (${claimable("status = 'processing' AND lease_until <= (SELECT now_ms FROM clock)", 'lease_until')}
), due AS (${claimable(
	"NOT EXISTS (SELECT 1 FROM expired) AND status = 'pending' AND available_at <= (SELECT now_ms FROM clock)",
	'available_at',
)}
)
UPDATE strata_outbox_delivery AS delivery SET
	status = CASE WHEN exhausted THEN 'failed' ELSE 'processing' END,
	attempts = attempts + CASE WHEN exhausted THEN 0 ELSE 1 END,
	lease_token = gen_random_uuid(),
	lease_until = CASE WHEN NOT exhausted THEN (SELECT now_ms FROM clock) + $3::bigint END,
	error_code = CASE WHEN exhausted THEN '${EXHAUSTED.code}' ELSE error_code END,
	error_message = CASE WHEN exhausted THEN '${EXHAUSTED.message}' ELSE error_message END
FROM (SELECT * FROM expired UNION ALL SELECT * FROM due) AS next
JOIN strata_outbox_event AS event ON event.id = next.event_id
WHERE delivery.event_id = next.event_id AND delivery.listener_name = next.listener_name
RETURNING event.*, delivery.listener_name, delivery.attempts, delivery.max_attempts,
	delivery.lease_token, delivery.status`;

/**
 * Changes a delivery whose lease is still this worker's. A wait for the row can use up the rest of
 * the lease, so the time is read once the row is locked.
 */
const whileLeased = (change: string) => `
WITH locked AS MATERIALIZED (
	SELECT event_id, listener_name, lease_until FROM strata_outbox_delivery
	WHERE event_id = $1 AND listener_name = $2 AND lease_token = $3 AND attempts = $4
		AND status = 'processing'
	FOR UPDATE
), held AS MATERIALIZED (
	SELECT event_id, listener_name, lease_until, ${DATABASE_NOW} AS now_ms FROM locked
)
UPDATE strata_outbox_delivery AS delivery SET ${change}
FROM held
WHERE delivery.event_id = held.event_id AND delivery.listener_name = held.listener_name
	AND held.lease_until > now_ms
RETURNING delivery.event_id`;

const RENEW = whileLeased('lease_until = now_ms + $5::bigint');

const FINISH = whileLeased(`
	status = $5::varchar, available_at = now_ms + $6::bigint, lease_until = NULL,
	completed_at = CASE WHEN $5::varchar = 'completed' THEN now_ms END, error_code = $7, error_message = $8`);

/** A delivery that waits for longer than a release takes. */
const UNREGISTERED_WARNING_AGE_MS = 3_600_000;

const OUTAGE_WARNING_INTERVAL_MS = 30_000;

const OUTAGE_BACKOFF_CAP_MS = 5_000;

/**
 * What the loops of one worker know of database outages: a bounded backoff between polls while
 * the database is unreachable, and one rate-limited warning pair per outage.
 */
class DatabaseOutages {
	private outages = 0;
	private failures = 0;
	private reported = false;
	private lastWarning: number | undefined;

	constructor(private readonly pollMs: number) {}

	/** Record a failed poll and return how long to wait before the next one. */
	lost(error: unknown): number {
		if (this.failures++ === 0) {
			this.outages++;
			const now = performance.now();

			if (this.lastWarning === undefined || now - this.lastWarning >= OUTAGE_WARNING_INTERVAL_MS) {
				this.reported = true;
				this.lastWarning = now;
				appLogger.warn('Outbox database connection lost', {
					...failureDiagnostics(error),
					strata_outbox_worker_database_outages_total: this.outages,
				});
			}
		}

		return Math.min(
			this.pollMs * 2 ** Math.min(this.failures - 1, 16),
			Math.max(this.pollMs, OUTAGE_BACKOFF_CAP_MS),
		);
	}

	/** A poll reached the database again. */
	recovered(): void {
		if (this.failures === 0) {
			return;
		}

		this.failures = 0;

		if (this.reported) {
			this.reported = false;
			appLogger.warn('Outbox database connection recovered', {
				strata_outbox_worker_database_outages_total: this.outages,
			});
		}
	}
}

/** Resolves after `delayMs`, or as soon as `signal` aborts. */
function pause(signal: AbortSignal, delayMs: number): Promise<void> {
	return new Promise<void>((resolve) => {
		const done = () => {
			clearTimeout(timer);
			signal.removeEventListener('abort', done);
			resolve();
		};

		const timer = setTimeout(done, delayMs);

		signal.addEventListener('abort', done, { once: true });

		if (signal.aborted) {
			done();
		}
	});
}

/** The application is stopping and admits nothing more. */
function applicationStopping(error: unknown): boolean {
	return (
		error instanceof ApplicationStateError &&
		(error.code === 'APPLICATION_NOT_READY' || error.code === 'APPLICATION_START_CANCELLED')
	);
}

/**
 * One claimed delivery's lease: the heartbeat that renews it and aborts the listener once it is
 * lost.
 */
class DeliveryLease {
	readonly controller = new AbortController();
	/** A heartbeat renewal that threw; kept for the failure log. */
	renewalFailure: { error: unknown } | undefined;
	/** The bounded failure code to persist, once one is known. */
	diagnostic: DeliveryFailure | null = null;
	private readonly heartbeat: LeaseHeartbeat;

	constructor(leaseMs: number, renew: () => Promise<boolean>) {
		this.heartbeat = runLeaseHeartbeat({
			leaseMs,
			renew: async () => {
				try {
					return await renew();
				} catch (error) {
					this.renewalFailure = { error };
					throw error;
				}
			},
			onLost: (loss) => {
				const failure = deliveryFailure(
					loss.reason === 'lost'
						? 'lease_lost'
						: loss.reason === 'expired'
							? 'lease_expired'
							: 'lease_renewal_failed',
				);

				this.diagnostic = failure;
				this.controller.abort(new Error(failure.message));
			},
		});
	}

	/** Stop renewing. */
	async release(): Promise<void> {
		await this.heartbeat.stop();
		this.check();
	}

	/** Observe expiry after an asynchronous continuation, before classifying its outcome. */
	check(): void {
		this.heartbeat.check();
	}
}

/** Claims due deliveries under a lease, runs their listeners and records each outcome. */
class OutboxWorker {
	constructor(private readonly context: OutboxContext) {}

	/** Deliver one due event. Resolves false when none was taken. */
	processNext(options: { signal?: AbortSignal } = {}): Promise<boolean> {
		return this.enter('outbox.process', () => {
			const { signal } = options;

			signal?.throwIfAborted();

			return async () => {
				const claim = await this.claim(signal);

				if (claim && claim !== 'exhausted') {
					await this.process(claim);
				}

				return claim !== null;
			};
		});
	}

	/**
	 * Deliver due events, up to `concurrency` at once, until `signal` aborts; the deliveries in
	 * hand end first.
	 */
	work(options: { signal: AbortSignal; pollMs?: number; concurrency?: number }): Promise<void> {
		return this.enter('outbox.worker', () => {
			const { signal } = options;

			const pollMs = positiveInteger(options.pollMs ?? 1000, 'pollMs');

			const concurrency = positiveInteger(options.concurrency ?? 1, 'concurrency');

			return () => this.serve(signal, pollMs, concurrency);
		});
	}

	/**
	 * Admit one worker call. Stopping the application does not cancel it: the caller's signal ends
	 * it. A call that cannot be made rejects.
	 */
	private enter<T>(policy: string, prepare: () => () => Promise<T>): Promise<T> {
		try {
			const run = prepare();

			this.context.assertIdle();

			const { coordinator } = this.context;

			return coordinator.invoke(
				{ kind: 'command', actor: { kind: 'system', policy } },
				(ports) => {
					assertOwnedSession(coordinator, ports.database);

					return run();
				},
				{ drainOnStop: true },
			);
		} catch (error) {
			return rejected(error);
		}
	}

	/**
	 * Run `concurrency` loops that each claim, run and settle one delivery after another. The
	 * failure that ends one stops the others too, once they have finished what they hold.
	 */
	private async serve(stop: AbortSignal, pollMs: number, concurrency: number): Promise<void> {
		const failed = new AbortController();

		const ending = AbortSignal.any([stop, failed.signal]);

		const outages = new DatabaseOutages(pollMs);

		let turn: Promise<unknown> = Promise.resolve();

		// The loops wait for work in turn: an idle worker asks once per poll, however many it has.
		const wait = (): Promise<Claim | null> => {
			const claim = turn.then(() => this.poll(ending, outages, pollMs));

			turn = claim.catch(() => {});

			return claim;
		};

		const unregistered = this.reportUnregistered(ending);

		const loops = await Promise.allSettled(
			Array.from({ length: concurrency }, async () => {
				try {
					for (let claim = await wait(); claim;) {
						await this.processOrWait(claim, ending, outages);

						// Work may be due while another loop sleeps between two polls: look before waiting.
						const found = await this.look(ending, outages, pollMs);

						claim = typeof found === 'number' ? await wait() : found;
					}
				} catch (error) {
					failed.abort(error);
					throw error;
				}
			}),
		);

		await unregistered;

		const failures = loops.flatMap((loop) => (loop.status === 'rejected' ? [loop.reason] : []));

		if (failures.length) {
			throw failures.length === 1
				? failures[0]
				: new AggregateError(failures, 'Outbox deliveries failed.');
		}
	}

	/** Say once what no worker takes: a listener that was renamed or removed leaves its deliveries. */
	private async reportUnregistered(stop: AbortSignal): Promise<void> {
		const waiting = await unregisteredDeliveries(this.context, {
			dueForMs: UNREGISTERED_WARNING_AGE_MS,
			stop,
		}).catch(() => []);

		if (waiting.length > 0) {
			appLogger.warn('Outbox deliveries wait for listeners that are not registered', {
				listeners: waiting.map(({ listenerName, event, count }) => ({
					listenerName,
					event,
					count,
				})),
			});
		}
	}

	/** Wait for the next due delivery and claim it. Resolves null once the worker is to end. */
	private async poll(
		stop: AbortSignal,
		outages: DatabaseOutages,
		pollMs: number,
	): Promise<Claim | null> {
		for (;;) {
			const found = await this.look(stop, outages, pollMs);

			if (typeof found !== 'number') {
				return found;
			}

			await pause(stop, found);
		}
	}

	/**
	 * Claim a due delivery. Resolves with how long to wait when none could be claimed, and null once
	 * the worker is to end.
	 */
	private async look(
		stop: AbortSignal,
		outages: DatabaseOutages,
		pollMs: number,
	): Promise<Claim | number | null> {
		if (stop.aborted) {
			return null;
		}

		try {
			const claim = await this.claim(stop);

			if (claim === 'exhausted') {
				return this.look(stop, outages, pollMs);
			}

			if (claim) {
				return claim;
			}

			outages.recovered();
		} catch (error) {
			if (applicationStopping(error) || (stop.aborted && error === stop.reason)) {
				return null;
			}

			if (databaseUnavailable(error)) {
				return outages.lost(error);
			}

			if (!retryable(error)) {
				throw error;
			}
		}

		return pollMs;
	}

	/**
	 * Process one claim. A lost database leaves it to the next owner of its lease; every other
	 * failure ends the worker.
	 */
	private async processOrWait(
		claim: Claim,
		stop: AbortSignal,
		outages: DatabaseOutages,
	): Promise<void> {
		try {
			await this.process(claim);
			outages.recovered();
		} catch (error) {
			// A stopping application admits not even the record of the delivery it cut off.
			if (applicationStopping(error)) {
				return;
			}

			if (!databaseUnavailable(error)) {
				throw error;
			}

			await pause(stop, outages.lost(error));
		}
	}

	/** Run a claimed delivery's listener under a renewed lease, then record the outcome. */
	private async process(claim: Claim): Promise<void> {
		const lease = new DeliveryLease(this.context.leaseMs, () => this.renew(claim));

		const outcome = await this.deliverUnderLease(claim, lease);

		await this.settle(claim, lease, outcome);
	}

	/** Run the listener; a failure becomes the delivery's diagnostic, never its message. */
	private async deliverUnderLease(
		claim: Claim,
		lease: DeliveryLease,
	): Promise<{ success: boolean; listenerFailure?: { error: unknown } }> {
		try {
			await this.deliver(claim, lease.controller.signal);

			return { success: true };
		} catch (error) {
			// Classify only framework-owned failures; listener exception text remains private.
			lease.diagnostic =
				permanentOutboxFailure(error) ?? lease.diagnostic ?? deliveryFailure('listener_failed');

			return { success: false, listenerFailure: { error } };
		} finally {
			await lease.release();
		}
	}

	private async deliver(claim: Claim, signal: AbortSignal): Promise<void> {
		const event = this.decode(claim);

		const workspace = await this.listenerWorkspace(event);

		await this.runListener(claim, event, workspace, signal);
	}

	/** The event a listener receives; a malformed row fails permanently. */
	private decode(claim: Claim): DurableEvent {
		const version = Number(claim.version);

		const workspaceId = claim.workspace_id === null ? null : Number(claim.workspace_id);

		if (
			!Number.isSafeInteger(version) ||
			version < 1 ||
			(workspaceId !== null && (!Number.isSafeInteger(workspaceId) || workspaceId < 1))
		) {
			throw new PermanentOutboxFailure('invalid_event');
		}

		if (
			typeof claim.payload !== 'string' ||
			new TextEncoder().encode(claim.payload).byteLength > this.context.maxPayloadBytes
		) {
			throw new PermanentOutboxFailure('invalid_payload');
		}

		let payload: unknown;

		try {
			payload = JSON.parse(claim.payload);
		} catch {
			throw new PermanentOutboxFailure('invalid_payload');
		}

		return { id: claim.id, name: claim.name, version, workspaceId, payload };
	}

	/** Resolver failures remain retryable; invalid returned workspace metadata does not. */
	private async listenerWorkspace(event: DurableEvent): Promise<WorkspaceContext | null> {
		const resolvedWorkspace =
			event.workspaceId === null
				? null
				: await this.context.privileged('workspace', (selected) =>
						this.context.workspaceResolver(selected, Number(event.workspaceId)),
					);

		let workspace: WorkspaceContext | null;

		try {
			workspace = snapshotWorkspaceContext(resolvedWorkspace);
		} catch {
			throw new PermanentOutboxFailure('workspace_unresolved');
		}

		if (event.workspaceId !== null && (!workspace || workspace.id !== event.workspaceId)) {
			throw new PermanentOutboxFailure('workspace_unresolved');
		}

		return workspace;
	}

	/** Workspace events run as that workspace on the runtime owner; others on the coordinator. */
	private async runListener(
		claim: Claim,
		event: DurableEvent,
		workspace: WorkspaceContext | null,
		signal: AbortSignal,
	): Promise<void> {
		const listenerOwner = workspace ? this.context.owner : this.context.coordinator;

		await listenerOwner.invoke(
			{
				kind: 'job',
				actor: { kind: 'system', policy: 'outbox.listener' },
				...(workspace ? { workspace: { id: workspace.id } } : {}),
				signal,
			},
			(ports, execution) => {
				assertOwnedSession(listenerOwner, ports.database);
				const handle = async (database: SelectedSession) => {
					const scope = assertOwnedSession(listenerOwner, database);

					scope.signal.throwIfAborted();
					const invoke = () =>
						runWithTraceparent(claim.traceparent, () =>
							claim.listener.handle(
								event,
								{
									signal: scope.signal,
									database,
									services: this.context.services,
								},
								execution,
							),
						);

					await (workspace ? runWithWorkspace(workspace, invoke) : workspaceContext.exit(invoke));
					scope.signal.throwIfAborted();
				};

				if (!this.context.workspaces) {
					return runSelectedModelSession(ports.database, () => handle(ports.database));
				}

				return workspace
					? ports.policy.run(
							ports.database,
							{ kind: 'workspace', workspaceId: workspace.id },
							handle,
						)
					: ports.database.transaction(handle);
			},
		);
	}

	/** Record the outcome, unless the lease is no longer this worker's. */
	private async settle(
		claim: Claim,
		lease: DeliveryLease,
		outcome: { success: boolean; listenerFailure?: { error: unknown } },
	): Promise<void> {
		lease.check();
		const failure =
			outcome.success && !lease.controller.signal.aborted
				? null
				: (lease.diagnostic ?? deliveryFailure('listener_failed'));

		const fields = failure && {
			...deliveryFields(claim),
			reason: failure.code,
			...failureDiagnostics(outcome.listenerFailure?.error ?? lease.renewalFailure?.error),
		};

		const settled = await this.finish(claim, failure).catch((error: unknown) => {
			// The lease runs out and the event is delivered again. Only the log can say why it failed.
			if (fields) {
				appLogger.warn('Outbox delivery failed and could not be recorded', fields);
			}

			throw error;
		});

		if (!fields || !settled) {
			return;
		}

		if (settled.status === 'failed') {
			appLogger.error('Outbox delivery failed', { ...fields, nextDelayMs: null });
		} else {
			appLogger.warn('Outbox delivery will retry', { ...fields, nextDelayMs: settled.delay });
		}
	}

	/** Take the next delivery, or record that its attempts are used up. Null when none is due. */
	private async claim(stop: AbortSignal | undefined): Promise<Claim | 'exhausted' | null> {
		const listeners = [...this.context.listeners.values()];

		const params = [
			listeners.map(({ name }) => name),
			listeners.map(({ event }) => event),
			this.context.leaseMs,
		];

		const [claimed] = await this.context.privileged(
			'claim',
			(db) => sql<ClaimedRow & { status: string }>(db, CLAIM_NEXT, params),
			{ drainOnStop: true, stop },
		);

		const listener = claimed && this.context.listeners.get(claimed.listener_name);

		if (!listener) {
			return null;
		}

		if (claimed.status === 'failed') {
			appLogger.error('Outbox delivery failed', {
				...deliveryFields(claimed),
				reason: EXHAUSTED.code,
				nextDelayMs: null,
			});

			return 'exhausted';
		}

		return { ...claimed, listener };
	}

	/** Extend the lease. Resolves false when it is no longer this worker's. */
	private renew(claim: Claim): Promise<boolean> {
		return this.changeLeased('renew', RENEW, claim, [this.context.leaseMs]);
	}

	/** Record the outcome. Resolves null when the lease is no longer this worker's. */
	private async finish(claim: Claim, failure: DeliveryFailure | null) {
		const status = !failure
			? 'completed'
			: failure.permanent || claim.attempts >= Number(claim.max_attempts)
				? 'failed'
				: 'pending';

		const delay = Math.min(
			this.context.retryDelayMs * 2 ** Math.min(claim.attempts - 1, 16),
			300_000,
		);

		const recorded = await this.changeLeased(
			'finish',
			FINISH,
			claim,
			[status, delay, failure?.code ?? null, failure?.message ?? null],
			{ drainOnStop: true },
		);

		return recorded ? { status, delay } : null;
	}

	private async changeLeased(
		phase: string,
		text: string,
		claim: Claim,
		changes: readonly unknown[],
		execution?: ExecutionOptions,
	): Promise<boolean> {
		const params = [claim.id, claim.listener_name, claim.lease_token, claim.attempts, ...changes];

		const rows = await this.context.privileged(phase, (db) => sql(db, text, params), execution);

		return rows.length > 0;
	}
}

export { OutboxWorker };
