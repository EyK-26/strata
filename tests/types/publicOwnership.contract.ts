/** Copied into installed package checks; no top-level database or event work. */
import * as core from '@getstrata/core';
import type {
	DatabaseSession,
	TransactionOptions,
	TransactionSession,
} from '@getstrata/core/database/session';
import type { EventListener } from '@getstrata/core/events';
import type * as events from '@getstrata/core/events';

export async function explicitPublicOwnershipContract(
	database: DatabaseSession,
	transaction: TransactionSession,
): Promise<void> {
	const bus: events.EventBus = new core.EventBus();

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
