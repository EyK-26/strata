import { PersistenceError } from '@getstrata/core/database/errors';

import {
	assertNoOwnedTransaction,
	assertOwnedSession,
	runOwnedSession,
} from '#strata-orm-internal';

import type { ExecutionOptions } from '../../contracts/application';
import type { SelectedSession } from '../../contracts/persistence';
import type { TransactionSession } from '../../database/session';
import { appLogger } from '../../logging/logger';
import { failureDiagnostics } from '../../logging/transportErrorCodes';
import { resolveTenant } from '../../tenant/resolveTenant';
import {
	runWithTenant,
	snapshotTenantContext,
	type TenantContext,
} from '../../tenant/tenantContext';
import { currentTraceparent, runWithTraceparent } from '../../tracing/traceContext';

import {
	type DeliveryFailure,
	deliveryFailure,
	isDeliveryFailureCode,
	PermanentOutboxFailure,
} from './diagnostics';
import {
	clock,
	databaseUnavailable,
	identifier,
	ownField,
	placeholders,
	positiveInteger,
	rejected,
	retryable,
	sql,
} from './support';
import { ownerBrand } from './types';
import type {
	Claim,
	DurableEvent,
	DurableListener,
	EventRow,
	FailedOutboxDelivery,
	OutboxDeliverySnapshot,
	SqlOutboxOptions,
	SqlOutboxOwner,
} from './types';
import { workerApplicationShutdown } from './workerTransport';

/** Opt-in SQL effects. Publishing writes only; workers execute listeners at least once. */
const MAX_FAILED_OUTBOX_DELIVERIES = 100;

function deliveryAttempts(row: { attempts: number | string; max_attempts: number | string }) {
	const attempts = Number(row.attempts);

	const maxAttempts = Number(row.max_attempts);

	if (
		!Number.isSafeInteger(attempts) ||
		attempts < 0 ||
		!Number.isSafeInteger(maxAttempts) ||
		maxAttempts < 1
	) {
		throw new Error('Invalid outbox delivery snapshot.');
	}

	return { attempts, maxAttempts };
}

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

class SqlOutbox {
	private readonly listeners = new Map<string, DurableListener>();
	private readonly leaseMs: number;
	private readonly maxAttempts: number;
	private readonly retryDelayMs: number;
	private readonly maxPayloadBytes: number;
	private readonly tenantResolver: (
		selected: TransactionSession,
		id: number,
	) => Promise<TenantContext | null>;
	private readonly owner: SqlOutboxOwner;
	private readonly operationsOwner: SqlOutboxOwner | undefined;
	private readonly coordinator: SqlOutboxOwner;
	private readonly tenancy: 'none' | 'rls';

	constructor(options: SqlOutboxOptions) {
		if (!['none', 'rls'].includes(options.tenancy)) {
			throw new TypeError('Outbox tenancy must be none or rls.');
		}

		const owners = options.operationsOwner
			? [options.owner, options.operationsOwner]
			: [options.owner];

		for (const owner of owners) {
			if (
				!owner ||
				Object.getOwnPropertyDescriptor(owner, ownerBrand)?.value !== owner ||
				!Object.isFrozen(owner) ||
				owner.app !== options.owner.app
			) {
				throw new TypeError('Outbox requires its original graph-owned identity.');
			}
		}

		if (options.tenancy === 'rls' && !options.operationsOwner) {
			throw new TypeError('RLS outbox requires a distinct operations connection.');
		}

		this.owner = options.owner;
		this.operationsOwner = options.operationsOwner;
		this.coordinator = options.operationsOwner ?? options.owner;
		this.tenancy = options.tenancy;
		this.leaseMs = positiveInteger(options.leaseMs ?? 60_000, 'leaseMs');
		this.maxAttempts = positiveInteger(options.maxAttempts ?? 5, 'maxAttempts');
		this.retryDelayMs = positiveInteger(options.retryDelayMs ?? 1_000, 'retryDelayMs');
		this.maxPayloadBytes = positiveInteger(options.maxPayloadBytes ?? 65_536, 'maxPayloadBytes');
		this.tenantResolver = options.resolveTenant ?? resolveTenant;
		for (const listener of options.listeners) {
			identifier(listener.name, 128);
			identifier(listener.event, 128);
			this.listeners.set(listener.name, listener);
		}
	}

	private async privileged<T>(
		phase: string,
		work: (selected: TransactionSession) => Promise<T>,
		options?: Readonly<{ execution?: ExecutionOptions; retrySignal?: AbortSignal }>,
	): Promise<T> {
		for (let attempt = 0; ; attempt++) {
			try {
				return await this.coordinator.invoke(
					{ kind: 'command', actor: { kind: 'system', policy: `outbox.${phase}` } },
					(ports) => {
						assertOwnedSession(this.coordinator, ports.database);

						return ports.database.transaction(async (selected) => {
							const result = await work(selected);

							// A lock wait can outlive the admitted execution's shutdown deadline.
							assertOwnedSession(this.coordinator, selected, true);

							return result;
						});
					},
					options?.execution,
				);
			} catch (error) {
				if (options?.retrySignal?.aborted || attempt >= 4 || !retryable(error)) {
					throw error;
				}

				await Bun.sleep(10 * (attempt + 1));

				if (options?.retrySignal?.aborted) {
					throw error;
				}
			}
		}
	}

	hasListener(name: string, event?: string): boolean {
		const listener = this.listeners.get(name);

		return listener !== undefined && (event === undefined || listener.event === event);
	}

	/** Read-only advisory observation: caller owns tenant/RLS scope; no implicit bypass. */
	getDelivery(
		db: SelectedSession,
		eventId: string,
		listenerName: string,
	): Promise<OutboxDeliverySnapshot | null> {
		try {
			const owner = this.observationOwner(db);

			identifier(eventId, 64);
			identifier(listenerName, 128);

			return runOwnedSession(owner, db, () => this.readDelivery(db, eventId, listenerName));
		} catch (error) {
			return rejected(error);
		}
	}
	private observationOwner(db: SelectedSession): SqlOutboxOwner {
		try {
			assertOwnedSession(this.owner, db);

			return this.owner;
		} catch (error) {
			if (
				!this.operationsOwner ||
				!(error instanceof PersistenceError) ||
				error.code !== 'DATABASE_TRANSACTION_SCOPE'
			) {
				throw error;
			}

			assertOwnedSession(this.operationsOwner, db);

			return this.operationsOwner;
		}
	}

	private async readDelivery(
		db: SelectedSession,
		eventId: string,
		listenerName: string,
	): Promise<OutboxDeliverySnapshot | null> {
		const p = placeholders(db, 2);

		const [row] = await sql<{
			status: string;
			attempts: number | string;
			max_attempts: number | string;
		}>(
			db,
			`SELECT status, attempts, max_attempts FROM strata_outbox_delivery WHERE event_id = ${p[0]} AND listener_name = ${p[1]} LIMIT 1`,
			[eventId, listenerName],
		);

		if (!row) {
			return null;
		}

		const { attempts, maxAttempts } = deliveryAttempts(row);

		const status = row.status;

		if (
			status !== 'pending' &&
			status !== 'processing' &&
			status !== 'failed' &&
			status !== 'completed'
		) {
			throw new Error('Invalid outbox delivery snapshot.');
		}

		return { status, attempts, maxAttempts };
	}

	publish(
		db: TransactionSession,
		name: string,
		payload: unknown,
		options: { tenantId: number | null; id?: string; version?: number },
	): Promise<string> {
		try {
			const origin = assertOwnedSession(this.owner, db, true);

			const declaredTenantId = ownField(options, 'tenantId');

			const tenantId =
				declaredTenantId === null ? null : positiveInteger(declaredTenantId, 'tenantId');

			if (tenantId !== (origin.tenant?.id ?? null)) {
				throw new Error('Outbox publication tenant must match its immutable execution.');
			}

			const copied = {
				tenantId,
				id: options.id,
				version: options.version,
				traceparent: currentTraceparent() ?? null,
			};

			return db.transaction((child) => this.persist(child, name, payload, copied));
		} catch (error) {
			return rejected(error);
		}
	}

	private async persist(
		db: TransactionSession,
		name: string,
		payload: unknown,
		options: { tenantId: number | null; id?: string; version?: number; traceparent: string | null },
	): Promise<string> {
		assertOwnedSession(this.owner, db, true);
		identifier(name, 128);
		const id = identifier(options.id ?? crypto.randomUUID(), 64);

		const version = positiveInteger(options.version ?? 1, 'version');

		const serialized = JSON.stringify(payload);

		if (
			serialized === undefined ||
			new TextEncoder().encode(serialized).byteLength > this.maxPayloadBytes
		) {
			throw new Error('Invalid or oversized durable payload.');
		}

		const listeners = [...this.listeners.values()].filter((listener) => listener.event === name);

		if (listeners.length === 0) {
			throw new Error('No durable listeners registered for this event.');
		}

		const tenantId = options.tenantId;

		if (tenantId !== null) {
			positiveInteger(tenantId, 'tenantId');
		}

		const token = crypto.randomUUID();

		const now = await clock(db);

		await sql(
			db,
			`INSERT INTO strata_outbox_event (id, name, version, tenant_id, payload, traceparent, created_at, publication_token)
      VALUES (${placeholders(db, 8).join(', ')})${db.dialect.upsertSuffix(['id'], [])}`,
			[id, name, version, tenantId, serialized, options.traceparent, now, token],
		);
		const [existing] = await sql<EventRow>(
			db,
			`SELECT * FROM strata_outbox_event WHERE id = ${placeholders(db, 1)[0]}`,
			[id],
		);

		if (
			!existing ||
			existing.name !== name ||
			Number(existing.version) !== version ||
			(existing.tenant_id === null ? null : Number(existing.tenant_id)) !== tenantId ||
			existing.payload !== serialized
		) {
			throw new Error('Conflicting durable event ID.');
		}

		// A duplicate cannot retroactively add listeners to the original delivery snapshot.
		if (existing.publication_token !== token) {
			return id;
		}

		for (const listener of listeners) {
			await sql(
				db,
				`INSERT INTO strata_outbox_delivery (event_id, listener_name, status, max_attempts, available_at)
        VALUES (${placeholders(db, 5).join(', ')})`,
				[id, listener.name, 'pending', this.maxAttempts, now],
			);
		}

		return id;
	}

	private async claim(applicationShutdown?: AbortSignal): Promise<Claim | 'exhausted' | null> {
		if (this.listeners.size === 0) {
			return null;
		}

		const acquire = async (db: TransactionSession) => {
			if (applicationShutdown?.aborted) {
				return null;
			}

			const now = await clock(db);

			const listeners = [...this.listeners.values()];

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
					exhausted ? null : now + this.leaseMs,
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

		return this.privileged(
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

		const [owner] = await sql<{ lease_until: number | string | null }>(
			db,
			`SELECT lease_until FROM strata_outbox_delivery WHERE event_id = ${p[0]}
        AND listener_name = ${p[1]} AND lease_token = ${p[2]} AND attempts = ${p[3]}
        AND status = 'processing'${db.dialect.rowLockClause()}`,
			[claim.id, claim.listener_name, claim.lease_token, claim.attempts],
		);

		if (!owner) {
			return null;
		}

		const now = await clock(db);

		return Number(owner.lease_until) > now ? now : null;
	}

	private async renew(claim: Claim): Promise<boolean> {
		return this.privileged('renew', async (db) => {
			const now = await this.lockLiveLease(db, claim);

			if (now === null) {
				return false;
			}

			const p = placeholders(db, 5);

			const until = now + this.leaseMs;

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

	private async finish(
		claim: Claim,
		failure: DeliveryFailure | null,
		signal: AbortSignal,
	): Promise<void> {
		const success = failure === null;

		await this.privileged(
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

				const delay = Math.min(this.retryDelayMs * 2 ** Math.min(claim.attempts - 1, 16), 300_000);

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
			},
			{ execution: success ? { drainOnStop: true } : undefined, retrySignal: signal },
		);
	}

	processNext(options: { signal?: AbortSignal } = {}): Promise<boolean> {
		return this.processOwned(options);
	}

	private processOwned(
		options: { signal?: AbortSignal; poll?: boolean; deferred?: (error: unknown) => void },
		applicationShutdown?: AbortSignal,
	): Promise<boolean> {
		try {
			applicationShutdown?.throwIfAborted();
			assertNoOwnedTransaction(this.owner);
			assertNoOwnedTransaction(this.coordinator);
		} catch (error) {
			return rejected(error);
		}

		return this.coordinator.invoke(
			{
				kind: 'command',
				actor: { kind: 'system', policy: 'outbox.process' },
				...(options.signal ? { signal: options.signal } : {}),
			},
			(ports) => {
				const scope = assertOwnedSession(this.coordinator, ports.database);

				return this.processSelected(
					{ signal: scope.signal, poll: options.poll === true, deferred: options.deferred },
					applicationShutdown,
				);
			},
		);
	}

	private async processSelected(
		options: { signal: AbortSignal; poll: boolean; deferred?: (error: unknown) => void },
		applicationShutdown?: AbortSignal,
	): Promise<boolean> {
		options.signal?.throwIfAborted();
		let claim: Claim | 'exhausted' | null;

		try {
			claim = await this.claim(applicationShutdown);
		} catch (error) {
			// Only the idle polling loop can defer a failed claim. Delivery has not started yet.
			if (
				options.poll &&
				!options.signal.aborted &&
				!applicationShutdown?.aborted &&
				retryable(error)
			) {
				options.deferred?.(error);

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

		const controller = new AbortController();

		const forward = () => controller.abort(options.signal?.reason);

		options.signal?.addEventListener('abort', forward, { once: true });

		if (options.signal?.aborted) {
			forward();
		}

		let renewal: Promise<void> | undefined;

		let renewalFailure: { error: unknown } | undefined;

		let diagnostic: DeliveryFailure | null = null;

		const loseLease = (failure: DeliveryFailure) => {
			diagnostic = failure;
			controller.abort(new Error(failure.message));
		};

		let watchdog = setTimeout(() => loseLease(deliveryFailure('lease_expired')), this.leaseMs);

		const heartbeat = setInterval(
			() => {
				if (renewal || controller.signal.aborted) {
					return;
				}

				renewal = (async () => {
					try {
						if (!(await this.renew(claim))) {
							loseLease(deliveryFailure('lease_lost'));
						} else {
							clearTimeout(watchdog);
							watchdog = setTimeout(
								() => loseLease(deliveryFailure('lease_expired')),
								this.leaseMs,
							);
						}
					} catch (error) {
						renewalFailure = { error };
						loseLease(deliveryFailure('lease_renewal_failed'));
					} finally {
						renewal = undefined;
					}
				})();
			},
			Math.max(10, Math.floor(this.leaseMs / 3)),
		);

		let success = false;

		let listenerFailure: { error: unknown } | undefined;

		try {
			const listener = this.listeners.get(claim.listener_name);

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
				new TextEncoder().encode(claim.payload).byteLength > this.maxPayloadBytes
			) {
				throw new PermanentOutboxFailure('invalid_payload');
			}

			let payload: unknown;

			try {
				payload = JSON.parse(claim.payload);
			} catch {
				throw new PermanentOutboxFailure('invalid_payload');
			}

			const event: DurableEvent = {
				id: claim.id,
				name: claim.name,
				version,
				tenantId,
				payload,
			};

			// Resolver failures remain retryable; invalid returned tenant metadata does not.
			const resolvedTenant =
				event.tenantId === null
					? null
					: await this.privileged('tenant', (selected) =>
							this.tenantResolver(selected, Number(event.tenantId)),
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

			const listenerOwner = tenant ? this.owner : this.coordinator;

			await listenerOwner.invoke(
				{
					kind: 'job',
					actor: { kind: 'system', policy: 'outbox.listener' },
					...(tenant ? { tenant: { id: tenant.id } } : {}),
					signal: controller.signal,
				},
				(ports) => {
					assertOwnedSession(listenerOwner, ports.database);
					const handle = async (database: SelectedSession) => {
						const scope = assertOwnedSession(listenerOwner, database);

						scope.signal.throwIfAborted();
						const invoke = () =>
							runWithTraceparent(claim.traceparent, () =>
								listener.handle(event, { signal: scope.signal, database }),
							);

						await (tenant ? runWithTenant(tenant, invoke) : invoke());
						scope.signal.throwIfAborted();
					};

					if (this.tenancy !== 'rls') {
						return handle(ports.database);
					}

					return tenant
						? ports.policy.run(ports.database, { kind: 'tenant', tenantId: tenant.id }, handle)
						: ports.database.transaction(handle);
				},
			);
			success = true;
		} catch (error) {
			listenerFailure = { error };
			// Classify only framework-owned failures; listener exception text remains private.
			diagnostic =
				error instanceof PermanentOutboxFailure
					? error.failure
					: (diagnostic ?? deliveryFailure('listener_failed'));
			success = false;
		} finally {
			clearInterval(heartbeat);
			await renewal;
			clearTimeout(watchdog);
			options.signal?.removeEventListener('abort', forward);
		}
		const failures = options.signal.aborted
			? [
					...(listenerFailure ? [listenerFailure.error] : []),
					...(renewalFailure ? [renewalFailure.error] : []),
				]
			: [];

		// Keep each actual failure occurrence and its canonical envelope intact.
		if (options.signal.aborted && !failures.includes(options.signal.reason)) {
			failures.unshift(options.signal.reason);
		}

		try {
			// An original transport setup signal proves this application's admission is
			// closing. Leave the lease recoverable; never attempt or reopen fresh finish SQL.
			if (!applicationShutdown?.aborted) {
				const failure =
					success && !controller.signal.aborted
						? null
						: options.signal.aborted
							? deliveryFailure('delivery_cancelled')
							: (diagnostic ?? deliveryFailure('listener_failed'));

				await this.finish(claim, failure, options.signal);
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

		options.signal.throwIfAborted();

		return true;
	}

	/** Stop admission on cancellation; handlers must observe the supplied signal to drain. */
	work(options: { signal: AbortSignal; pollMs?: number }): Promise<void> {
		try {
			assertNoOwnedTransaction(this.owner);
			assertNoOwnedTransaction(this.coordinator);

			const shutdownPort = Object.getOwnPropertyDescriptor(options, workerApplicationShutdown);

			const applicationShutdown =
				shutdownPort && 'value' in shutdownPort && shutdownPort.value instanceof AbortSignal
					? shutdownPort.value
					: undefined;

			const pollMs = positiveInteger(options.pollMs ?? 1000, 'pollMs');

			return this.coordinator.invoke(
				{
					kind: 'command',
					actor: { kind: 'system', policy: 'outbox.worker' },
					signal: options.signal,
				},
				async (ports) => {
					const { signal } = assertOwnedSession(this.coordinator, ports.database);

					const pause = (delayMs: number) =>
						new Promise<void>((resolve) => {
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
							await pause(outages.lost(unavailable.error));
							continue;
						}

						outages.recovered();

						if (!processed) {
							await pause(pollMs);
						}
					}
				},
			);
		} catch (error) {
			return rejected(error);
		}
	}

	/** Bounded operator view over the configured operations scope, with safe diagnostics only. */
	listFailed(limit = 50): Promise<readonly FailedOutboxDelivery[]> {
		try {
			assertNoOwnedTransaction(this.owner);
			assertNoOwnedTransaction(this.coordinator);

			if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_FAILED_OUTBOX_DELIVERIES) {
				throw new RangeError(
					`Failed outbox limit must be between 1 and ${MAX_FAILED_OUTBOX_DELIVERIES}.`,
				);
			}
		} catch (error) {
			return rejected(error);
		}

		return this.privileged('failed', async (db) => {
			const rows = await sql<{
				event_id: string;
				listener_name: string;
				attempts: number | string;
				max_attempts: number | string;
				error_code: string | null;
			}>(
				db,
				`SELECT event_id, listener_name, attempts, max_attempts, error_code
        FROM strata_outbox_delivery WHERE status = 'failed'
        ORDER BY available_at DESC, event_id DESC, listener_name DESC
        LIMIT ${db.dialect.placeholder(1)}`,
				[limit],
			);

			return rows.map((row) => ({
				eventId: identifier(row.event_id, 64),
				listenerName: identifier(row.listener_name, 128),
				...deliveryAttempts(row),
				errorCode: isDeliveryFailureCode(row.error_code) ? row.error_code : null,
			}));
		});
	}

	/** Delete retained events only after all of their deliveries have completed and aged out. */
	pruneCompleted(retentionDays = 7, limit = 1_000): Promise<number> {
		try {
			assertNoOwnedTransaction(this.owner);
			assertNoOwnedTransaction(this.coordinator);

			if (!Number.isSafeInteger(retentionDays) || retentionDays < 1 || retentionDays > 36_500) {
				throw new RangeError('Outbox retention must be between 1 and 36500 days.');
			}

			if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1_000) {
				throw new RangeError('Outbox prune limit must be between 1 and 1000 events.');
			}
		} catch (error) {
			return rejected(error);
		}

		return this.privileged('prune', async (db) => {
			const cutoff = (await clock(db)) - retentionDays * 86_400_000;

			const [cutoffParameter, limitParameter] = placeholders(db, 2);

			const deleted = await sql<{ id: string }>(
				db,
				`WITH candidates AS (
          SELECT event.id FROM strata_outbox_event AS event
          WHERE event.created_at < ${cutoffParameter} AND EXISTS (
            SELECT 1 FROM strata_outbox_delivery AS delivery WHERE delivery.event_id = event.id
          ) AND NOT EXISTS (
            SELECT 1 FROM strata_outbox_delivery AS delivery WHERE delivery.event_id = event.id
              AND (delivery.status <> 'completed' OR delivery.completed_at IS NULL OR delivery.completed_at >= ${cutoffParameter})
          )
          ORDER BY event.created_at, event.id LIMIT ${limitParameter} FOR UPDATE OF event SKIP LOCKED
        )
        DELETE FROM strata_outbox_event AS event USING candidates
        WHERE event.id = candidates.id RETURNING event.id`,
				[cutoff, limit],
			);

			return deleted.length;
		});
	}

	/** Operator operation: retains the event and atomically makes one failed delivery eligible. */
	replay(eventId: string, listenerName: string): Promise<boolean> {
		try {
			assertNoOwnedTransaction(this.owner);
			assertNoOwnedTransaction(this.coordinator);
			identifier(eventId, 64);
			identifier(listenerName, 128);
		} catch (error) {
			return rejected(error);
		}

		return this.coordinator.invoke(
			{ kind: 'command', actor: { kind: 'system', policy: 'outbox.replay-operation' } },
			(ports) => {
				assertOwnedSession(this.coordinator, ports.database);
				identifier(eventId, 64);
				identifier(listenerName, 128);

				return this.privileged('replay', async (db) => {
					const now = await clock(db);

					const p = placeholders(db, 3);

					const changed = await sql<{ event_id: string }>(
						db,
						`UPDATE strata_outbox_delivery SET status = 'pending', attempts = 0, available_at = ${p[0]},
        lease_token = NULL, lease_until = NULL, completed_at = NULL, error_code = NULL, error_message = NULL
        WHERE event_id = ${p[1]} AND listener_name = ${p[2]} AND status = 'failed' RETURNING event_id`,
						[now, eventId, listenerName],
					);

					return changed.length > 0;
				});
			},
		);
	}
}

export { MAX_FAILED_OUTBOX_DELIVERIES, SqlOutbox };
