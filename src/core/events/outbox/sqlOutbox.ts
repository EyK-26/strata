import {
	assertNoOwnedTransaction,
	assertOwnedSession,
	runOwnedSession,
} from '#strata-orm-internal';

import type { ExecutionOptions } from '../../contracts/application';
import type { SelectedSession } from '../../contracts/persistence';
import type { TransactionSession } from '../../database/session';
import { resolveTenant } from '../../tenant/resolveTenant';
import {
	runWithTenant,
	snapshotTenantContext,
	type TenantContext,
} from '../../tenant/tenantContext';

import {
	clock,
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
	OutboxDeliverySnapshot,
	SqlOutboxOptions,
	SqlOutboxOwner,
} from './types';
import { workerApplicationShutdown } from './workerTransport';

/** Opt-in SQL effects. Publishing writes only; workers execute listeners at least once. */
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
	private readonly tenancy: 'none' | 'column' | 'rls';

	constructor(options: SqlOutboxOptions) {
		if (
			!options.owner ||
			Object.getOwnPropertyDescriptor(options.owner, ownerBrand)?.value !== options.owner ||
			!Object.isFrozen(options.owner)
		) {
			throw new TypeError('Outbox requires its original graph-owned identity.');
		}

		this.owner = options.owner;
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
				return await this.owner.invoke(
					{ kind: 'command', actor: { kind: 'system', policy: `outbox.${phase}` } },
					(ports) => {
						assertOwnedSession(this.owner, ports.database);

						return this.tenancy === 'rls'
							? ports.policy.run(ports.database, { kind: 'bypass' }, work)
							: ports.database.transaction(work);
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
			assertOwnedSession(this.owner, db);
			identifier(eventId, 64);
			identifier(listenerName, 128);

			return runOwnedSession(this.owner, db, () => this.readDelivery(db, eventId, listenerName));
		} catch (error) {
			return rejected(error);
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
		};

		return db.transaction((child) => this.persist(child, name, payload, copied));
	}

	private async persist(
		db: TransactionSession,
		name: string,
		payload: unknown,
		options: { tenantId: number | null; id?: string; version?: number },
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
			`INSERT INTO strata_outbox_event (id, name, version, tenant_id, payload, created_at, publication_token)
      VALUES (${placeholders(db, 7).join(', ')})${db.dialect.upsertSuffix(['id'], [])}`,
			[id, name, version, tenantId, serialized, now, token],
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
		const acquire = async (db: TransactionSession) => {
			if (applicationShutdown?.aborted) {
				return null;
			}

			const now = await clock(db);

			const p = placeholders(db, 2);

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
				`SELECT ${columns} FROM strata_outbox_delivery WHERE status = 'processing' AND lease_until <= ${p[0]}
        ORDER BY lease_until, event_id, listener_name LIMIT 1${db.dialect.rowLockClause(true)}`,
				[now],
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
						`SELECT ${columns} FROM strata_outbox_delivery WHERE status = 'pending' AND available_at <= ${p[0]}
        ORDER BY available_at, event_id, listener_name LIMIT 1${db.dialect.rowLockClause(true)}`,
						[now],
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
        attempts = ${q[3]}, error_code = ${exhausted ? "'attempts_exhausted'" : 'error_code'} WHERE event_id = ${q[4]} AND listener_name = ${q[5]} AND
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

	private async renew(claim: Claim): Promise<boolean> {
		return this.privileged('renew', async (db) => {
			const now = await clock(db);

			const p = placeholders(db, 5);

			await sql(
				db,
				`UPDATE strata_outbox_delivery SET lease_until = ${p[0]} WHERE event_id = ${p[1]}
        AND listener_name = ${p[2]} AND lease_token = ${p[3]} AND status = 'processing' AND lease_until > ${p[4]}`,
				[now + this.leaseMs, claim.id, claim.listener_name, claim.lease_token, now],
			);
			const q = placeholders(db, 3);

			const [owner] = await sql<{ lease_until: number }>(
				db,
				`SELECT lease_until FROM strata_outbox_delivery WHERE event_id = ${q[0]} AND listener_name = ${q[1]} AND lease_token = ${q[2]} AND status = 'processing'${db.dialect.rowLockClause()}`,
				[claim.id, claim.listener_name, claim.lease_token],
			);

			return Number(owner?.lease_until) > now;
		});
	}

	private async finish(claim: Claim, success: boolean, signal: AbortSignal): Promise<void> {
		await this.privileged(
			'finish',
			async (db) => {
				if (success && signal.aborted) {
					return;
				}

				const lease = placeholders(db, 4);

				const [owner] = await sql<{ lease_until: number | null }>(
					db,
					`SELECT lease_until FROM strata_outbox_delivery WHERE event_id = ${lease[0]}
        AND listener_name = ${lease[1]} AND lease_token = ${lease[2]} AND attempts = ${lease[3]}
        AND status = 'processing'${db.dialect.rowLockClause()}`,
					[claim.id, claim.listener_name, claim.lease_token, claim.attempts],
				);

				if (!owner) {
					return;
				}

				const now = await clock(db);

				if (Number(owner.lease_until) <= now) {
					return;
				}

				const status = success
					? 'completed'
					: claim.attempts >= Number(claim.max_attempts)
						? 'failed'
						: 'pending';

				const delay = Math.min(this.retryDelayMs * 2 ** Math.min(claim.attempts - 1, 16), 300_000);

				const p = placeholders(db, 9);

				await sql(
					db,
					`UPDATE strata_outbox_delivery SET status = ${p[0]}, available_at = ${p[1]}, completed_at = ${p[2]},
        error_code = ${p[3]}, lease_until = NULL WHERE event_id = ${p[4]} AND listener_name = ${p[5]}
        AND lease_token = ${p[6]} AND status = 'processing' AND lease_until > ${p[7]} AND attempts = ${p[8]}`,
					[
						status,
						now + delay,
						success ? now : null,
						success ? null : 'listener_failed',
						claim.id,
						claim.listener_name,
						claim.lease_token,
						now,
						claim.attempts,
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
		options: { signal?: AbortSignal },
		applicationShutdown?: AbortSignal,
	): Promise<boolean> {
		try {
			applicationShutdown?.throwIfAborted();
			assertNoOwnedTransaction(this.owner);
		} catch (error) {
			return rejected(error);
		}

		return this.owner.invoke(
			{
				kind: 'command',
				actor: { kind: 'system', policy: 'outbox.process' },
				...(options.signal ? { signal: options.signal } : {}),
			},
			(ports) => {
				const scope = assertOwnedSession(this.owner, ports.database);

				return this.processSelected({ signal: scope.signal }, applicationShutdown);
			},
		);
	}

	private async processSelected(
		options: { signal: AbortSignal },
		applicationShutdown?: AbortSignal,
	): Promise<boolean> {
		options.signal?.throwIfAborted();
		const claim = await this.claim(applicationShutdown);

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

		let watchdog = setTimeout(
			() => controller.abort(new Error('Outbox lease expired.')),
			this.leaseMs,
		);

		const heartbeat = setInterval(
			() => {
				if (renewal || controller.signal.aborted) {
					return;
				}

				renewal = (async () => {
					try {
						if (!(await this.renew(claim))) {
							controller.abort(new Error('Outbox ownership lost.'));
						} else {
							clearTimeout(watchdog);
							watchdog = setTimeout(
								() => controller.abort(new Error('Outbox lease expired.')),
								this.leaseMs,
							);
						}
					} catch (error) {
						renewalFailure = { error };
						controller.abort(new Error('Outbox lease renewal failed.'));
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
				throw new Error('Durable listener is not registered.');
			}

			const event: DurableEvent = {
				id: claim.id,
				name: claim.name,
				version: Number(claim.version),
				tenantId: claim.tenant_id === null ? null : Number(claim.tenant_id),
				payload: JSON.parse(claim.payload),
			};

			// Install a detached snapshot, never the resolver's own (possibly shared) object.
			const tenant =
				event.tenantId === null
					? null
					: snapshotTenantContext(
							await this.privileged('tenant', (selected) =>
								this.tenantResolver(selected, Number(event.tenantId)),
							),
						);

			if (event.tenantId !== null && (!tenant || tenant.id !== event.tenantId)) {
				throw new Error('Outbox tenant could not be resolved.');
			}

			await this.owner.invoke(
				{
					kind: 'job',
					actor: { kind: 'system', policy: 'outbox.listener' },
					...(tenant ? { tenant: { id: tenant.id } } : {}),
					signal: controller.signal,
				},
				(ports) => {
					assertOwnedSession(this.owner, ports.database);
					const handle = async (database: SelectedSession) => {
						const scope = assertOwnedSession(this.owner, database);

						scope.signal.throwIfAborted();
						const invoke = () => listener.handle(event, { signal: scope.signal, database });

						await (tenant ? runWithTenant(tenant, invoke) : invoke());
						scope.signal.throwIfAborted();
					};

					if (this.tenancy === 'rls') {
						return ports.policy.run(
							ports.database,
							tenant ? { kind: 'tenant', tenantId: tenant.id } : { kind: 'bypass' },
							handle,
						);
					}

					return handle(ports.database);
				},
			);
			success = true;
		} catch (error) {
			listenerFailure = { error };
			// Provider exception messages may contain secrets. Persist a bounded failure code only.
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
				await this.finish(claim, success && !controller.signal.aborted, options.signal);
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
		let workerSignal: AbortSignal;

		let applicationShutdown: AbortSignal | undefined;

		let pollMs: number;

		try {
			assertNoOwnedTransaction(this.owner);

			const shutdownPort = Object.getOwnPropertyDescriptor(options, workerApplicationShutdown);

			applicationShutdown =
				shutdownPort && 'value' in shutdownPort && shutdownPort.value instanceof AbortSignal
					? shutdownPort.value
					: undefined;
			workerSignal = options.signal;
			pollMs = positiveInteger(options.pollMs ?? 1000, 'pollMs');
		} catch (error) {
			return rejected(error);
		}

		return this.owner.invoke(
			{
				kind: 'command',
				actor: { kind: 'system', policy: 'outbox.worker' },
				signal: workerSignal,
			},
			async (ports) => {
				const { signal } = assertOwnedSession(this.owner, ports.database);

				while (!signal.aborted) {
					if (await this.processOwned({ signal }, applicationShutdown)) {
						continue;
					}

					await new Promise<void>((resolve) => {
						const done = () => {
							clearTimeout(timer);
							signal.removeEventListener('abort', done);
							resolve();
						};

						const timer = setTimeout(done, pollMs);

						signal.addEventListener('abort', done, { once: true });

						if (signal.aborted) {
							done();
						}
					});
				}
			},
		);
	}

	/** Operator operation: retains the event and atomically makes one failed delivery eligible. */
	replay(eventId: string, listenerName: string): Promise<void> {
		try {
			assertNoOwnedTransaction(this.owner);
			identifier(eventId, 64);
			identifier(listenerName, 128);
		} catch (error) {
			return rejected(error);
		}

		return this.owner.invoke(
			{ kind: 'command', actor: { kind: 'system', policy: 'outbox.replay-operation' } },
			(ports) => {
				assertOwnedSession(this.owner, ports.database);
				identifier(eventId, 64);
				identifier(listenerName, 128);

				return this.privileged('replay', async (db) => {
					const now = await clock(db);

					const p = placeholders(db, 3);

					await sql(
						db,
						`UPDATE strata_outbox_delivery SET status = 'pending', attempts = 0, available_at = ${p[0]},
        lease_token = NULL, lease_until = NULL, completed_at = NULL, error_code = NULL
        WHERE event_id = ${p[1]} AND listener_name = ${p[2]} AND status = 'failed'`,
						[now, eventId, listenerName],
					);
				});
			},
		);
	}
}

export { SqlOutbox };
