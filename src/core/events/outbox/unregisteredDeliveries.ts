import type { OutboxContext } from './outboxContext';
import { DATABASE_NOW, identifier, sql } from './support';

/** Deliveries that no worker takes, because their listener is not registered for the event. */
interface UnregisteredOutboxDeliveries {
	readonly listenerName: string;
	readonly event: string;
	readonly count: number;
	/** How long the first of them has been due. */
	readonly oldestAgeMs: number;
}

/**
 * The due deliveries, by listener and event, that this application's workers leave alone.
 * `dueForMs` counts only those that have been due for as long; `stop` ends the read.
 */
async function unregisteredDeliveries(
	context: OutboxContext,
	{ dueForMs = 0, stop }: { readonly dueForMs?: number; readonly stop?: AbortSignal } = {},
): Promise<readonly UnregisteredOutboxDeliveries[]> {
	const listeners = [...context.listeners.values()];

	const rows = await context.privileged(
		'unregistered',
		(db) =>
			sql<{ listener_name: string; event: string; count: number; oldest: number | string }>(
				db,
				`WITH clock AS MATERIALIZED (SELECT ${DATABASE_NOW} AS now_ms)
				SELECT delivery.listener_name, event.name AS event, count(*)::integer AS count,
					(SELECT now_ms FROM clock) - min(delivery.available_at) AS oldest
				FROM strata_outbox_delivery AS delivery
				JOIN strata_outbox_event AS event ON event.id = delivery.event_id
				WHERE delivery.status IN ('pending', 'processing')
					AND delivery.available_at <= (SELECT now_ms FROM clock) - $3::bigint
					AND (delivery.status = 'pending' OR delivery.lease_until <= (SELECT now_ms FROM clock))
					AND NOT EXISTS (
						SELECT 1 FROM unnest($1::text[], $2::text[]) AS registered(listener_name, event)
						WHERE registered.listener_name = delivery.listener_name AND registered.event = event.name
					)
				GROUP BY delivery.listener_name, event.name
				ORDER BY oldest DESC, delivery.listener_name, event.name`,
				[listeners.map(({ name }) => name), listeners.map(({ event }) => event), dueForMs],
			),
		{ stop },
	);

	return rows.map((row) => ({
		listenerName: identifier(row.listener_name, 128),
		event: identifier(row.event, 128),
		count: row.count,
		oldestAgeMs: Number(row.oldest),
	}));
}

export type { UnregisteredOutboxDeliveries };
export { unregisteredDeliveries };
