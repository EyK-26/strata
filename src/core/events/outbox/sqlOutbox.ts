import type { SelectedSession } from '../../contracts/persistence';
import { assertOwnedSession } from '../../database/ormInternal';
import type { TransactionSession } from '../../database/session';

import { OutboxContext } from './outboxContext';
import { MAX_FAILED_OUTBOX_DELIVERIES, OutboxOperations } from './outboxOperations';
import { OutboxPublisher, type PublishOptions } from './outboxPublisher';
import { OutboxWorker } from './outboxWorker';
import { listenerSources } from './support';
import type {
	DurableListener,
	FailedOutboxDelivery,
	OutboxDeliverySnapshot,
	SqlOutboxOptions,
} from './types';

export type FlowPublisher = Readonly<Pick<SqlOutbox, 'publish'>>;

const publishingContexts = new WeakMap<FlowPublisher, OutboxContext>();

/** Verify the original owner without handing operations capabilities to application jobs. */
export function jobFlowScope(
	publisher: FlowPublisher,
	tx: TransactionSession,
	listener: DurableListener,
): number | null {
	const context = publishingContexts.get(publisher);

	const registered = context?.listeners.get(listener.name);

	if (
		!context ||
		!registered ||
		(registered !== listener && listenerSources.get(registered) !== listener)
	) {
		throw new Error('Expected the application publisher and a registered flow listener.');
	}

	const tenantId = assertOwnedSession(context.owner, tx, true).tenant?.id ?? null;

	if (tenantId === null ? context.coordinator !== context.owner : context.tenancy !== 'rls') {
		throw new Error('Job flows require the configured application tenant scope.');
	}

	return tenantId;
}

/**
 * Opt-in SQL effects. Publishing writes only; workers execute listeners at least once.
 * One configuration shared by the publisher, the lease worker and the operator commands.
 */
class SqlOutbox {
	private readonly publisher: OutboxPublisher;
	private readonly worker: OutboxWorker;
	private readonly context: OutboxContext;
	private readonly operations: OutboxOperations;

	constructor(options: SqlOutboxOptions) {
		const context = new OutboxContext(options);

		this.context = context;
		publishingContexts.set(this, context);
		this.publisher = new OutboxPublisher(context);
		this.worker = new OutboxWorker(context);
		this.operations = new OutboxOperations(context);
	}

	/** A detached publish-only capability for application providers and job flows. */
	asPublisher(): FlowPublisher {
		const publisher = Object.freeze({ publish: this.publish.bind(this) });

		publishingContexts.set(publisher, this.context);

		return publisher;
	}

	hasListener(name: string, event?: string): boolean {
		return this.publisher.hasListener(name, event);
	}

	/** Read-only advisory observation: caller owns tenant/RLS scope; no implicit bypass. */
	getDelivery(
		db: SelectedSession,
		eventId: string,
		listenerName: string,
	): Promise<OutboxDeliverySnapshot | null> {
		return this.operations.getDelivery(db, eventId, listenerName);
	}

	publish(
		db: TransactionSession,
		name: string,
		payload: unknown,
		options?: PublishOptions,
	): Promise<string> {
		return this.publisher.publish(db, name, payload, options);
	}

	processNext(options: { signal?: AbortSignal } = {}): Promise<boolean> {
		return this.worker.processNext(options);
	}

	/** Stop admission on cancellation; handlers must observe the supplied signal to drain. */
	work(options: { signal: AbortSignal; pollMs?: number }): Promise<void> {
		return this.worker.work(options);
	}

	/** Bounded operator view over the configured operations scope, with safe diagnostics only. */
	listFailed(limit?: number): Promise<readonly FailedOutboxDelivery[]> {
		return this.operations.listFailed(limit);
	}

	/** Delete retained events only after all of their deliveries have completed and aged out. */
	pruneCompleted(retentionDays?: number, limit?: number): Promise<number> {
		return this.operations.pruneCompleted(retentionDays, limit);
	}

	/** Operator operation: retains the event and atomically makes one failed delivery eligible. */
	replay(eventId: string, listenerName: string): Promise<boolean> {
		return this.operations.replay(eventId, listenerName);
	}
}

export { MAX_FAILED_OUTBOX_DELIVERIES, SqlOutbox };
