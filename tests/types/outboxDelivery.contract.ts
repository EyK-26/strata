import type { DatabaseSession } from '#core/database/session';
import type { OutboxDeliverySnapshot, SqlOutbox } from '#core/events/outbox/index';

export async function inspectDeliveryContract(outbox: SqlOutbox, selected: DatabaseSession) {
	const delivery: OutboxDeliverySnapshot | null = await outbox.getDelivery(
		selected,
		'event',
		'listener',
	);

	const replayed: boolean = await outbox.replay('event', 'listener');

	void replayed;

	if (delivery) {
		const attempts: number = delivery.attempts;

		// @ts-expect-error Inspection does not expose private payloads.
		delivery.payload;
		// @ts-expect-error Inspection does not expose renewable lease tokens.
		delivery.leaseToken;
		// @ts-expect-error Snapshot fields are readonly.
		delivery.status = 'pending';
		void attempts;
	}
}
