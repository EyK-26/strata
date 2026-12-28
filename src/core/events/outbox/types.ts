import type { ExecutionContext } from '../../contracts/application';
import type { PersistenceInvocation, SelectedSession } from '../../contracts/persistence';
import type { ServiceDeclaration } from '../../contracts/services';
import type { ServiceResolver, ServiceToken } from '../../contracts/token';
import type { SessionOwnerIdentity } from '../../database/ormInternal';
import type { TransactionSession } from '../../database/session';
import type { WorkspaceContext } from '../../workspace/workspaceContext';

import type { DeliveryFailureCode } from './diagnostics';
import type { SqlOutbox } from './sqlOutbox';

interface DurableEvent {
	readonly id: string;
	readonly name: string;
	readonly version: number;
	readonly workspaceId: number | null;
	readonly payload: unknown;
}

/** What a durable listener receives with each delivery. */
interface DurableListenerContext {
	/** Aborts when the delivery's lease is lost or the worker stops. */
	readonly signal: AbortSignal;
	/** The delivery's session: workspace-scoped for a workspace event under RLS. */
	readonly database: SelectedSession;
	/**
	 * The application container, read-only. Resolve services inside `handle`, which runs in
	 * the event's workspace context, so workspace-aware services act for that workspace. It holds no
	 * database session: database work stays on `database`.
	 */
	readonly services: ServiceResolver;
}

interface DurableListener {
	readonly name: string;
	readonly event: string;
	handle(
		event: DurableEvent,
		context: DurableListenerContext,
		execution?: ExecutionContext,
	): Promise<void>;
}

export type OutboxDeliveryStatus = 'pending' | 'processing' | 'failed' | 'completed';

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

/** What `forget` deleted, and what it kept of the same listener. */
interface ForgottenOutboxDeliveries {
	readonly forgotten: number;
	/** A worker is running these. */
	readonly running: number;
	/** These wait for a listener that is registered. */
	readonly registered: number;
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
	readonly workspaces: boolean;
	readonly listeners: readonly DurableListener[];
	/** The application services listeners receive; without them, resolving one throws. */
	readonly services?: ServiceResolver;
	readonly leaseMs?: number;
	readonly maxAttempts?: number;
	readonly retryDelayMs?: number;
	readonly maxPayloadBytes?: number;
	readonly resolveWorkspace?: (
		selected: TransactionSession,
		id: number,
	) => Promise<WorkspaceContext | null>;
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
	workspace_id: number | null;
	payload: string;
	traceparent: string | null;
	created_at: number;
	publication_token: string;
}

interface ClaimedRow extends EventRow {
	listener_name: string;
	attempts: number;
	max_attempts: number;
	lease_token: string;
}

export { ownerBrand };
export type {
	ClaimedRow,
	DurableEvent,
	DurableListener,
	DurableListenerContext,
	EventRow,
	FailedOutboxDelivery,
	ForgottenOutboxDeliveries,
	OutboxDeliverySnapshot,
	SqlOutboxBindingOptions,
	SqlOutboxBindings,
	SqlOutboxOptions,
	SqlOutboxOwner,
};
