import type { ServiceDeclaration } from '@getstrata/core/contracts/services';
import type { ServiceToken } from '@getstrata/core/contracts/token';

import type { SessionOwnerIdentity } from '#strata-orm-internal';

import type { PersistenceInvocation, SelectedSession } from '../../contracts/persistence';
import type { TransactionSession } from '../../database/session';
import type { TenantContext } from '../../tenant/tenantContext';

import type { DeliveryFailureCode } from './diagnostics';
import type { SqlOutbox } from './sqlOutbox';

interface DurableEvent {
	readonly id: string;
	readonly name: string;
	readonly version: number;
	readonly tenantId: number | null;
	readonly payload: unknown;
}

interface DurableListener {
	readonly name: string;
	readonly event: string;
	handle(
		event: DurableEvent,
		context: Readonly<{ signal: AbortSignal; database: SelectedSession }>,
	): Promise<void>;
}

type OutboxDeliveryStatus = 'pending' | 'processing' | 'failed' | 'completed';

interface OutboxDeliverySnapshot {
	readonly status: OutboxDeliveryStatus;
	readonly attempts: number;
	readonly maxAttempts: number;
}

interface FailedOutboxDelivery extends Pick<OutboxDeliverySnapshot, 'attempts' | 'maxAttempts'> {
	readonly eventId: string;
	readonly listenerName: string;
	readonly errorCode: DeliveryFailureCode | null;
}

const ownerBrand: unique symbol = Symbol('sql.outbox.owner');

interface SqlOutboxOwner extends SessionOwnerIdentity {
	readonly invoke: PersistenceInvocation;
	readonly [ownerBrand]: object;
}

interface SqlOutboxBindingOptions {
	readonly invoke: PersistenceInvocation;
	readonly connection: string;
	/** Separately configured operator pool in the same application's canonical graph. */
	readonly operations?: Readonly<{ connection: string; invoke: PersistenceInvocation }>;
	readonly tenancy: 'none' | 'column' | 'rls';
	readonly listeners: readonly DurableListener[];
	readonly leaseMs?: number;
	readonly maxAttempts?: number;
	readonly retryDelayMs?: number;
	readonly maxPayloadBytes?: number;
	readonly resolveTenant?: (
		selected: TransactionSession,
		id: number,
	) => Promise<TenantContext | null>;
}

interface SqlOutboxOptions extends Omit<
	SqlOutboxBindingOptions,
	'invoke' | 'connection' | 'operations'
> {
	readonly owner: SqlOutboxOwner;
	readonly operationsOwner?: SqlOutboxOwner;
}

interface SqlOutboxBindings {
	readonly token: ServiceToken<SqlOutbox>;
	readonly services: readonly ServiceDeclaration[];
}

interface EventRow {
	id: string;
	name: string;
	version: number;
	tenant_id: number | null;
	payload: string;
	traceparent: string | null;
	created_at: number;
	publication_token: string;
}

interface Claim extends EventRow {
	listener_name: string;
	attempts: number;
	max_attempts: number;
	lease_token: string;
}

export { ownerBrand };
export type {
	Claim,
	DurableEvent,
	DurableListener,
	EventRow,
	FailedOutboxDelivery,
	OutboxDeliverySnapshot,
	OutboxDeliveryStatus,
	SqlOutboxBindingOptions,
	SqlOutboxBindings,
	SqlOutboxOptions,
	SqlOutboxOwner,
};
