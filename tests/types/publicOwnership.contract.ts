/** Copied into installed package checks; no top-level database or event work. */
import type { EstablishedDatabasePolicy } from '#core/contracts/persistence';
import type {
	DatabaseSession,
	TransactionOptions,
	TransactionSession,
} from '#core/database/session';
import { EventBus } from '#core/events/eventBusClass';
import type { EventListener } from '#core/events/index';
import type * as events from '#core/events/index';

export async function explicitPublicOwnershipContract(
	database: DatabaseSession,
	transaction: TransactionSession,
): Promise<void> {
	const bus: events.EventBus = new EventBus();

	const listener: EventListener = async (_payload) => {};

	const off: () => void = bus.listen('orders.created', listener);

	off();
	const options: TransactionOptions = { acquisitionSignal: new AbortController().signal };

	const value: number = await database.transaction(async (selected) => {
		selected.afterCommit(() => {});
		selected.requestRollback();

		return 42;
	}, options);

	transaction.afterCommit(async () => {});
	transaction.requestRollback();
	// @ts-expect-error The execution root cannot register transaction observers.
	database.afterCommit(() => {});
	void value;
}

export function establishedPolicyContract(): void {
	// @ts-expect-error An established database policy names a tenant or an identifier.
	const unbounded: EstablishedDatabasePolicy = { kind: 'bypass' };

	void unbounded;
}
