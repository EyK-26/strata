import type { ExecutionOptions } from '../../contracts/application';
import { createDeferredServices, type ServiceResolver } from '../../contracts/token';
import { assertNoOwnedTransaction, assertOwnedSession } from '../../database/ormInternal';
import type { TransactionSession } from '../../database/session';
import { resolveTenant } from '../../tenant/resolveTenant';
import type { TenantContext } from '../../tenant/tenantContext';

import { identifier, positiveInteger, retryable } from './support';
import { ownerBrand } from './types';
import type { DurableListener, SqlOutboxOptions, SqlOutboxOwner } from './types';

/**
 * The validated configuration and connection owners that the publisher, the worker and the
 * operator commands of one `SqlOutbox` share.
 */
class OutboxContext {
	readonly listeners = new Map<string, DurableListener>();
	readonly leaseMs: number;
	readonly maxAttempts: number;
	readonly retryDelayMs: number;
	readonly maxPayloadBytes: number;
	readonly tenantResolver: (
		selected: TransactionSession,
		id: number,
	) => Promise<TenantContext | null>;
	/** Publications and tenant-scoped listeners. */
	readonly owner: SqlOutboxOwner;
	readonly operationsOwner: SqlOutboxOwner | undefined;
	/** Leases, system listeners and operator commands: the operations owner when configured. */
	readonly coordinator: SqlOutboxOwner;
	readonly tenancy: 'none' | 'rls';
	/** What listeners receive as `services`. */
	readonly services: ServiceResolver;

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
		this.services =
			options.services ??
			createDeferredServices(
				'Durable listener services are unavailable: this outbox was created without application services.',
			).services;
		for (const listener of options.listeners) {
			identifier(listener.name, 128);
			identifier(listener.event, 128);
			this.listeners.set(listener.name, listener);
		}
	}

	/** Worker loops and operator commands open their own executions, never inside a caller's. */
	assertIdle(): void {
		assertNoOwnedTransaction(this.owner);
		assertNoOwnedTransaction(this.coordinator);
	}

	/**
	 * One coordinator transaction under the `outbox.<phase>` system policy, retried a bounded
	 * number of times on a retryable database failure. `stop` ends the wait for a connection, a
	 * statement and the next attempt; it rolls back what is not yet committing.
	 */
	async privileged<T>(
		phase: string,
		work: (selected: TransactionSession) => Promise<T>,
		{ stop, ...execution }: ExecutionOptions & { readonly stop?: AbortSignal } = {},
	): Promise<T> {
		for (let attempt = 0; ; attempt++) {
			try {
				return await this.coordinator.invoke(
					{ kind: 'command', actor: { kind: 'system', policy: `outbox.${phase}` }, signal: stop },
					(ports) => {
						assertOwnedSession(this.coordinator, ports.database);

						return ports.database.transaction(async (selected) => {
							const result = await work(selected);

							// A lock wait can outlive the admitted execution's shutdown deadline.
							assertOwnedSession(this.coordinator, selected, true);

							return result;
						});
					},
					execution,
				);
			} catch (error) {
				if (attempt < 4 && retryable(error)) {
					await Bun.sleep(10 * (attempt + 1));

					if (!stop?.aborted) {
						continue;
					}
				}

				throw error;
			}
		}
	}
}

export { OutboxContext };
