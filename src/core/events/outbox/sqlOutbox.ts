import type { SelectedSession } from '../../contracts/persistence';
import type { TransactionSession } from '../../database/session';

import { OutboxContext } from './outboxContext';
import { MAX_FAILED_OUTBOX_DELIVERIES, OutboxOperations } from './outboxOperations';
import { OutboxPublisher, type PublishOptions } from './outboxPublisher';
import { OutboxWorker } from './outboxWorker';
import type {
	FailedOutboxDelivery,
	ForgottenOutboxDeliveries,
	OutboxDeliverySnapshot,
	SqlOutboxOptions,
} from './types';
import type { UnregisteredOutboxDeliveries } from './unregisteredDeliveries';

/**
 * Opt-in SQL effects. Publishing writes only; workers execute listeners at least once.
 * One configuration shared by the publisher, the lease worker and the operator commands.
 */
class SqlOutbox {
	private readonly publisher: OutboxPublisher;
	private readonly worker: OutboxWorker;
	private readonly operations: OutboxOperations;

	constructor(options: SqlOutboxOptions) {
		const context = new OutboxContext(options);

		this.publisher = new OutboxPublisher(context);
		this.worker = new OutboxWorker(context);
		this.operations = new OutboxOperations(context);
	}

	/** A detached publish-only capability for application providers. */
	asPublisher(): Readonly<Pick<SqlOutbox, 'publish'>> {
		return Object.freeze({ publish: this.publish.bind(this) });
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

	/**
	 * Deliver due events, up to `concurrency` at once, until `signal` aborts; the deliveries in
	 * hand end first.
	 */
	work(options: { signal: AbortSignal; pollMs?: number; concurrency?: number }): Promise<void> {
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

	/** The due deliveries whose listener is not registered: no worker of this application takes them. */
	listUnregistered(): Promise<readonly UnregisteredOutboxDeliveries[]> {
		return this.operations.listUnregistered();
	}

	/**
	 * Operator operation: retains the event and atomically makes one failed delivery eligible.
	 * Refuses a listener that is not registered for the event, since no worker would run it.
	 */
	retry(eventId: string, listenerName: string): Promise<boolean> {
		return this.operations.retry(eventId, listenerName);
	}

	/**
	 * Operator operation: deletes what is left to deliver to one listener, of one event or of all,
	 * then the events without a delivery. It keeps a delivery that a worker is running, and one of
	 * a registered listener unless it has failed. Completed deliveries belong to `pruneCompleted`.
	 */
	forget(listenerName: string, eventId?: string): Promise<ForgottenOutboxDeliveries> {
		return this.operations.forget(listenerName, eventId);
	}
}

export { MAX_FAILED_OUTBOX_DELIVERIES, SqlOutbox };
