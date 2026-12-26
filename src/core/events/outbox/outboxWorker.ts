import type { SelectedSession } from '../../contracts/persistence';
import { assertOwnedSession, runSelectedModelSession } from '../../database/ormInternal';
import type { TransactionSession } from '../../database/session';
import { appLogger } from '../../logging/logger';
import { failureDiagnostics } from '../../logging/transportErrorCodes';
import { type LeaseHeartbeat, runLeaseHeartbeat } from '../../runtime/leaseHeartbeat';
import {
	runWithTenant,
	snapshotTenantContext,
	type TenantContext,
	tenantContext,
} from '../../tenant/tenantContext';
import { runWithTraceparent } from '../../tracing/traceContext';

import {
	type DeliveryFailure,
	deliveryFailure,
	PermanentOutboxFailure,
	permanentOutboxFailure,
} from './diagnostics';
import type { OutboxContext } from './outboxContext';
import {
	clock,
	clockMilliseconds,
	databaseUnavailable,
	placeholders,
	positiveInteger,
	rejected,
	retryable,
	sql,
} from './support';
import type { Claim, DurableEvent, DurableListener, EventRow } from './types';
import { workerApplicationShutdown } from './workerTransport';

const OUTAGE_WARNING_INTERVAL_MS = 30_000;

const OUTAGE_BACKOFF_CAP_MS = 5_000;

/**
 * One worker loop's view of database outages: a bounded backoff between polls while the
 * database is unreachable, and one rate-limited warning pair per outage.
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

type ProcessOptions = { signal: AbortSignal; poll: boolean; deferred?: (error: unknown) => void };

/**
 * One claimed delivery's lease: the caller's cancellation forwarded to the listener, and the
 * heartbeat that renews the lease and aborts the listener once it is lost.
 */
class DeliveryLease {
	readonly controller = new AbortController();
	/** A heartbeat renewal that threw; kept so cancellation can report it. */
	renewalFailure: { error: unknown } | undefined;
	/** The bounded failure code to persist, once one is known. */
	diagnostic: DeliveryFailure | null = null;
	private readonly heartbeat: LeaseHeartbeat;
	private readonly forward = () => this.controller.abort(this.signal?.reason);

	constructor(
		private readonly signal: AbortSignal,
		leaseMs: number,
		renew: () => Promise<boolean>,
	) {
		signal?.addEventListener('abort', this.forward, { once: true });

		if (signal?.aborted) {
			this.forward();
		}

		this.heartbeat = runLeaseHeartbeat({
			leaseMs,
			// Cancellation joins the actual renewal. Its rejection is still a cause
			// even if expiry was already the heartbeat's first loss.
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

	/** Stop renewing and detach from the caller's signal. */
	async release(): Promise<void> {
		await this.heartbeat.stop();
		this.check();
		this.signal?.removeEventListener('abort', this.forward);
	}

	/** Observe expiry after an asynchronous continuation, before classifying its outcome. */
	check(): void {
		this.heartbeat.check();
	}
}

/** Claims due deliveries under a lease, runs their listeners and records each outcome. */
class OutboxWorker {
	constructor(private readonly context: OutboxContext) {}

	processNext(options: { signal?: AbortSignal } = {}): Promise<boolean> {
		return this.processOwned(options);
	}

	/** Stop admission on cancellation; handlers must observe the supplied signal to drain. */
	work(options: { signal: AbortSignal; pollMs?: number }): Promise<void> {
		try {
			this.context.assertIdle();

			const shutdownPort = Object.getOwnPropertyDescriptor(options, workerApplicationShutdown);

			const applicationShutdown =
				shutdownPort && 'value' in shutdownPort && shutdownPort.value instanceof AbortSignal
					? shutdownPort.value
					: undefined;

			const pollMs = positiveInteger(options.pollMs ?? 1000, 'pollMs');

			const { coordinator } = this.context;

			return coordinator.invoke(
				{
					kind: 'command',
					actor: { kind: 'system', policy: 'outbox.worker' },
					signal: options.signal,
				},
				async (ports) => {
					const { signal } = assertOwnedSession(coordinator, ports.database);

					const outages = new DatabaseOutages(pollMs);

					while (!signal.aborted) {
						let unavailable: { error: unknown } | undefined;

						let processed = false;

						try {
							processed = await this.processOwned(
								{
									signal,
									poll: true,
									deferred: (error) => {
										if (databaseUnavailable(error)) {
											unavailable = { error };
										}
									},
								},
								applicationShutdown,
							);
						} catch (error) {
							// Only a lost database is survivable; shutdown and other failures still end the loop.
							if (signal.aborted || applicationShutdown?.aborted || !databaseUnavailable(error)) {
								throw error;
							}

							unavailable = { error };
						}

						if (unavailable) {
							await pause(signal, outages.lost(unavailable.error));
							continue;
						}

						outages.recovered();

						if (!processed) {
							await pause(signal, pollMs);
						}
					}
				},
			);
		} catch (error) {
			return rejected(error);
		}
	}

	private processOwned(
		options: { signal?: AbortSignal; poll?: boolean; deferred?: (error: unknown) => void },
		applicationShutdown?: AbortSignal,
	): Promise<boolean> {
		try {
			applicationShutdown?.throwIfAborted();
			this.context.assertIdle();
		} catch (error) {
			return rejected(error);
		}

		const { coordinator } = this.context;

		return coordinator.invoke(
			{
				kind: 'command',
				actor: { kind: 'system', policy: 'outbox.process' },
				...(options.signal ? { signal: options.signal } : {}),
			},
			(ports) => {
				const scope = assertOwnedSession(coordinator, ports.database);

				return this.processSelected(
					{ signal: scope.signal, poll: options.poll === true, deferred: options.deferred },
					applicationShutdown,
				);
			},
		);
	}

	/**
	 * Claim one due delivery, run its listener under a renewed lease, then record the outcome.
	 * Resolves false when nothing was due (or an idle poll deferred a failed claim).
	 */
	private async processSelected(
		options: ProcessOptions,
		applicationShutdown?: AbortSignal,
	): Promise<boolean> {
		options.signal?.throwIfAborted();
		let claim: Claim | 'exhausted' | null;

		try {
			claim = await this.claim(applicationShutdown);
		} catch (error) {
			if (this.deferClaimFailure(error, options, applicationShutdown)) {
				return false;
			}

			throw error;
		}

		applicationShutdown?.throwIfAborted();

		if (!claim) {
			return false;
		}

		if (claim === 'exhausted') {
			return true;
		}

		const leased = claim;

		const lease = new DeliveryLease(options.signal, this.context.leaseMs, () => this.renew(leased));

		const outcome = await this.deliverUnderLease(leased, lease);

		return this.settle(leased, lease, outcome, options.signal, applicationShutdown);
	}

	/** Only the idle polling loop can defer a failed claim. Delivery has not started yet. */
	private deferClaimFailure(
		error: unknown,
		options: ProcessOptions,
		applicationShutdown: AbortSignal | undefined,
	): boolean {
		if (
			options.poll &&
			!options.signal.aborted &&
			!applicationShutdown?.aborted &&
			retryable(error)
		) {
			options.deferred?.(error);

			return true;
		}

		return false;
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
		const { listener, event } = this.decode(claim);

		const tenant = await this.listenerTenant(event);

		await this.runListener(claim, listener, event, tenant, signal);
	}

	/** The registered listener and the event it receives; malformed rows fail permanently. */
	private decode(claim: Claim): { listener: DurableListener; event: DurableEvent } {
		const listener = this.context.listeners.get(claim.listener_name);

		if (!listener || listener.event !== claim.name) {
			throw new PermanentOutboxFailure('listener_unregistered');
		}

		const version = Number(claim.version);

		const tenantId = claim.tenant_id === null ? null : Number(claim.tenant_id);

		if (
			!Number.isSafeInteger(version) ||
			version < 1 ||
			(tenantId !== null && (!Number.isSafeInteger(tenantId) || tenantId < 1))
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

		return { listener, event: { id: claim.id, name: claim.name, version, tenantId, payload } };
	}

	/** Resolver failures remain retryable; invalid returned tenant metadata does not. */
	private async listenerTenant(event: DurableEvent): Promise<TenantContext | null> {
		const resolvedTenant =
			event.tenantId === null
				? null
				: await this.context.privileged('tenant', (selected) =>
						this.context.tenantResolver(selected, Number(event.tenantId)),
					);

		let tenant: TenantContext | null;

		try {
			tenant = snapshotTenantContext(resolvedTenant);
		} catch {
			throw new PermanentOutboxFailure('tenant_unresolved');
		}

		if (event.tenantId !== null && (!tenant || tenant.id !== event.tenantId)) {
			throw new PermanentOutboxFailure('tenant_unresolved');
		}

		return tenant;
	}

	/** Tenant events run as that tenant on the runtime owner; others on the coordinator. */
	private async runListener(
		claim: Claim,
		listener: DurableListener,
		event: DurableEvent,
		tenant: TenantContext | null,
		signal: AbortSignal,
	): Promise<void> {
		const listenerOwner = tenant ? this.context.owner : this.context.coordinator;

		await listenerOwner.invoke(
			{
				kind: 'job',
				actor: { kind: 'system', policy: 'outbox.listener' },
				...(tenant ? { tenant: { id: tenant.id } } : {}),
				signal,
			},
			(ports, execution) => {
				assertOwnedSession(listenerOwner, ports.database);
				const handle = async (database: SelectedSession) => {
					const scope = assertOwnedSession(listenerOwner, database);

					scope.signal.throwIfAborted();
					const invoke = () =>
						runWithTraceparent(claim.traceparent, () =>
							listener.handle(
								event,
								{
									signal: scope.signal,
									database,
									services: this.context.services,
								},
								execution,
							),
						);

					await (tenant ? runWithTenant(tenant, invoke) : tenantContext.exit(invoke));
					scope.signal.throwIfAborted();
				};

				if (this.context.tenancy !== 'rls') {
					return runSelectedModelSession(ports.database, () => handle(ports.database));
				}

				return tenant
					? ports.policy.run(ports.database, { kind: 'tenant', tenantId: tenant.id }, handle)
					: ports.database.transaction(handle);
			},
		);
	}

	/**
	 * Record the outcome unless the application is shutting down, then surface the caller's
	 * cancellation together with the failures it interrupted.
	 */
	private async settle(
		claim: Claim,
		lease: DeliveryLease,
		outcome: { success: boolean; listenerFailure?: { error: unknown } },
		signal: AbortSignal,
		applicationShutdown: AbortSignal | undefined,
	): Promise<boolean> {
		const failures = signal.aborted
			? [
					...(outcome.listenerFailure ? [outcome.listenerFailure.error] : []),
					...(lease.renewalFailure ? [lease.renewalFailure.error] : []),
				]
			: [];

		// Keep each actual failure occurrence and its canonical envelope intact.
		if (signal.aborted && !failures.includes(signal.reason)) {
			failures.unshift(signal.reason);
		}

		try {
			// An original transport setup signal proves this application's admission is
			// closing. Leave the lease recoverable; never attempt or reopen fresh finish SQL.
			if (!applicationShutdown?.aborted) {
				lease.check();
				const failure =
					outcome.success && !lease.controller.signal.aborted
						? null
						: signal.aborted
							? deliveryFailure('delivery_cancelled')
							: (lease.diagnostic ?? deliveryFailure('listener_failed'));

				const settled = await this.finish(claim, failure, signal);

				if (failure && settled) {
					const terminal = settled.status === 'failed';

					const fields = {
						eventId: claim.id,
						listener: claim.listener_name,
						attempt: claim.attempts,
						maxAttempts: Number(claim.max_attempts),
						nextDelayMs: terminal ? null : settled.delay,
						reason: failure.code,
						...failureDiagnostics(outcome.listenerFailure?.error ?? lease.renewalFailure?.error),
					};

					if (terminal) {
						appLogger.error('Outbox delivery failed', fields);
					} else {
						appLogger.warn('Outbox delivery will retry', fields);
					}
				}
			}
		} catch (error) {
			if (failures.length) {
				throw new AggregateError([...failures, error], 'Outbox cancellation and finish failed.');
			}

			throw error;
		}

		// Persist only the bounded delivery code, then preserve actual caller cancellation
		// and the listener's canonical failure occurrences after all renewal work settles.
		if (failures.length === 1) {
			throw failures[0];
		}

		if (failures.length > 1) {
			throw new AggregateError(failures, 'Outbox delivery cancelled.');
		}

		signal.throwIfAborted();

		return true;
	}

	private async claim(applicationShutdown?: AbortSignal): Promise<Claim | 'exhausted' | null> {
		if (this.context.listeners.size === 0) {
			return null;
		}

		const acquire = async (db: TransactionSession) => {
			if (applicationShutdown?.aborted) {
				return null;
			}

			const now = await clock(db);

			const listeners = [...this.context.listeners.values()];

			const p = placeholders(db, 1 + listeners.length * 2);

			const registered = listeners
				.map(
					(_listener, index) =>
						`(strata_outbox_delivery.listener_name = ${p[index * 2 + 1]} AND registered_event.name = ${p[index * 2 + 2]})`,
				)
				.join(' OR ');

			const eligible = ` AND EXISTS (SELECT 1 FROM strata_outbox_event AS registered_event
        WHERE registered_event.id = strata_outbox_delivery.event_id AND (${registered}))`;

			const claimParams = [
				now,
				...listeners.flatMap((listener) => [listener.name, listener.event]),
			];

			// Separate indexed scans avoid locking the entire due set during a filesort.
			// Recover expired owners first so a constant arrival stream cannot starve recovery.
			const columns = 'event_id, listener_name, attempts, max_attempts';

			const [expired] = await sql<{
				event_id: string;
				listener_name: string;
				attempts: number;
				max_attempts: number;
			}>(
				db,
				`SELECT ${columns} FROM strata_outbox_delivery WHERE status = 'processing' AND lease_until <= ${p[0]}${eligible}
        ORDER BY lease_until, event_id, listener_name LIMIT 1${db.dialect.rowLockClause(true)}`,
				claimParams,
			);

			const delivery =
				expired ??
				(
					await sql<{
						event_id: string;
						listener_name: string;
						attempts: number;
						max_attempts: number;
					}>(
						db,
						`SELECT ${columns} FROM strata_outbox_delivery WHERE status = 'pending' AND available_at <= ${p[0]}${eligible}
        ORDER BY available_at, event_id, listener_name LIMIT 1${db.dialect.rowLockClause(true)}`,
						claimParams,
					)
				)[0];

			if (!delivery) {
				return null;
			}

			const [event] = await sql<EventRow>(
				db,
				`SELECT * FROM strata_outbox_event WHERE id = ${p[0]}`,
				[delivery.event_id],
			);

			if (!event) {
				throw new Error('Outbox event missing for delivery.');
			}

			if (applicationShutdown?.aborted) {
				return null;
			}

			const candidate = { ...event, ...delivery };

			const token = crypto.randomUUID();

			const exhausted = Number(candidate.attempts) >= Number(candidate.max_attempts);

			const q = placeholders(db, 9);

			await sql(
				db,
				`UPDATE strata_outbox_delivery SET status = ${q[0]}, lease_token = ${q[1]}, lease_until = ${q[2]},
        attempts = ${q[3]}, error_code = ${exhausted ? "'attempts_exhausted'" : 'error_code'},
        error_message = ${exhausted ? "'The delivery attempt limit was exhausted.'" : 'error_message'} WHERE event_id = ${q[4]} AND listener_name = ${q[5]} AND
        ((status = 'pending' AND available_at <= ${q[6]}) OR (status = 'processing' AND lease_until <= ${q[7]})) AND attempts = ${q[8]}`,
				[
					exhausted ? 'failed' : 'processing',
					token,
					exhausted ? null : now + this.context.leaseMs,
					Number(candidate.attempts) + (exhausted ? 0 : 1),
					candidate.id,
					candidate.listener_name,
					now,
					now,
					candidate.attempts,
				],
			);
			const [owner] = await sql<{ lease_token: string }>(
				db,
				`SELECT lease_token FROM strata_outbox_delivery WHERE event_id = ${p[0]} AND listener_name = ${p[1]}${db.dialect.rowLockClause()}`,
				[candidate.id, candidate.listener_name],
			);

			if (owner?.lease_token !== token) {
				return null;
			}

			if (exhausted) {
				return 'exhausted' as const;
			}

			return { ...candidate, attempts: Number(candidate.attempts) + 1, lease_token: token };
		};

		return this.context.privileged(
			'claim',
			acquire,
			applicationShutdown
				? { execution: { drainOnStop: true }, retrySignal: applicationShutdown }
				: undefined,
		);
	}

	// A lock wait can consume the rest of the lease. Sample database time only after
	// the row is ours, under the same transaction that will renew or finish it.
	private async lockLiveLease(db: TransactionSession, claim: Claim): Promise<number | null> {
		const p = placeholders(db, 4);

		const [owner] = await sql<{ lease_until: number | string | null; now_ms: number | string }>(
			db,
			`WITH locked AS MATERIALIZED (
        SELECT lease_until FROM strata_outbox_delivery WHERE event_id = ${p[0]}
        AND listener_name = ${p[1]} AND lease_token = ${p[2]} AND attempts = ${p[3]}
        AND status = 'processing'${db.dialect.rowLockClause()}
      ) SELECT lease_until, ${db.dialect.epochMillisecondsExpression()} AS now_ms FROM locked`,
			[claim.id, claim.listener_name, claim.lease_token, claim.attempts],
		);

		if (!owner) {
			return null;
		}

		const now = clockMilliseconds(owner.now_ms);

		return Number(owner.lease_until) > now ? now : null;
	}

	private async renew(claim: Claim): Promise<boolean> {
		return this.context.privileged('renew', async (db) => {
			const now = await this.lockLiveLease(db, claim);

			if (now === null) {
				return false;
			}

			const p = placeholders(db, 5);

			const until = now + this.context.leaseMs;

			const [renewed] = await sql<{ lease_until: number | string }>(
				db,
				`UPDATE strata_outbox_delivery SET lease_until = ${p[0]} WHERE event_id = ${p[1]}
        AND listener_name = ${p[2]} AND lease_token = ${p[3]} AND status = 'processing' AND lease_until > ${p[4]}
        RETURNING lease_until`,
				[until, claim.id, claim.listener_name, claim.lease_token, now],
			);

			return Number(renewed?.lease_until) === until;
		});
	}

	private async finish(claim: Claim, failure: DeliveryFailure | null, signal: AbortSignal) {
		const success = failure === null;

		return this.context.privileged(
			'finish',
			async (db) => {
				if (success && signal.aborted) {
					return;
				}

				const now = await this.lockLiveLease(db, claim);

				if (now === null) {
					return;
				}

				const status = success
					? 'completed'
					: failure?.permanent || claim.attempts >= Number(claim.max_attempts)
						? 'failed'
						: 'pending';

				const delay = Math.min(
					this.context.retryDelayMs * 2 ** Math.min(claim.attempts - 1, 16),
					300_000,
				);

				const p = placeholders(db, 10);

				await sql(
					db,
					`UPDATE strata_outbox_delivery SET status = ${p[0]}, available_at = ${p[1]}, completed_at = ${p[2]},
        error_code = ${p[3]}, error_message = ${p[9]}, lease_until = NULL WHERE event_id = ${p[4]} AND listener_name = ${p[5]}
        AND lease_token = ${p[6]} AND status = 'processing' AND lease_until > ${p[7]} AND attempts = ${p[8]}`,
					[
						status,
						now + delay,
						success ? now : null,
						failure?.code ?? null,
						claim.id,
						claim.listener_name,
						claim.lease_token,
						now,
						claim.attempts,
						failure?.message ?? null,
					],
				);

				return { status, delay };
			},
			{ execution: success ? { drainOnStop: true } : undefined, retrySignal: signal },
		);
	}
}

export { OutboxWorker };
