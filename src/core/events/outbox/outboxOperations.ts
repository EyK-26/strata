import type { SelectedSession } from '../../contracts/persistence';
import { PersistenceError } from '../../database/errors';
import { assertOwnedSession, runOwnedSession } from '../../database/ormInternal';
import type { TransactionSession } from '../../database/session';

import { isDeliveryFailureCode } from './diagnostics';
import type { OutboxContext } from './outboxContext';
import { DATABASE_NOW, identifier, rejected, sql } from './support';
import type {
	FailedOutboxDelivery,
	ForgottenOutboxDeliveries,
	OutboxDeliverySnapshot,
	SqlOutboxOwner,
} from './types';
import {
	unregisteredDeliveries,
	type UnregisteredOutboxDeliveries,
} from './unregisteredDeliveries';

const MAX_FAILED_OUTBOX_DELIVERIES = 100;

function deliveryAttempts(row: { attempts: number | string; max_attempts: number | string }) {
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

	return { attempts, maxAttempts };
}

/** What one listener ($1) has still to handle, of one event ($2) or, with null, of all. */
const UNFINISHED = `strata_outbox_delivery AS delivery
	JOIN strata_outbox_event AS event ON event.id = delivery.event_id
	WHERE delivery.listener_name = $1 AND ($2::text IS NULL OR delivery.event_id = $2)
		AND delivery.status <> 'completed'`;

/** A worker holds a live lease on the delivery. */
const RUNNING = `(delivery.status = 'processing' AND COALESCE(delivery.lease_until, 0) > ${DATABASE_NOW})`;

/**
 * Deletes a batch of the deliveries that `forget` may delete; $3 is the event their listener is
 * registered for, or null. The events are locked first, as `pruneCompleted` does, and read again
 * after the deletion, so the last of two deliveries deleted at once takes the event with it.
 */
async function forgetBatch(db: TransactionSession, selection: readonly unknown[]): Promise<number> {
	const chosen = await sql<{ event_id: string }>(
		db,
		`SELECT delivery.event_id FROM ${UNFINISHED} AND NOT ${RUNNING}
			AND (delivery.status = 'failed' OR event.name IS DISTINCT FROM $3::text)
		ORDER BY delivery.event_id LIMIT 1000 FOR UPDATE`,
		selection,
	);

	const events = chosen.map(({ event_id }) => event_id);

	await sql(
		db,
		'DELETE FROM strata_outbox_delivery WHERE listener_name = $1 AND event_id = ANY($2::text[])',
		[selection[0], events],
	);
	await sql(
		db,
		`DELETE FROM strata_outbox_event AS event WHERE id = ANY($1::text[]) AND NOT EXISTS (
			SELECT 1 FROM strata_outbox_delivery AS delivery WHERE delivery.event_id = event.id
		)`,
		[events],
	);

	return events.length;
}

/** Observation and operator commands: what failed or waits, retry, forget and prune. */
class OutboxOperations {
	constructor(private readonly context: OutboxContext) {}

	/** Read-only advisory observation: caller owns tenant/RLS scope; no implicit bypass. */
	getDelivery(
		db: SelectedSession,
		eventId: string,
		listenerName: string,
	): Promise<OutboxDeliverySnapshot | null> {
		try {
			const owner = this.observationOwner(db);

			identifier(eventId, 64);
			identifier(listenerName, 128);

			return runOwnedSession(owner, db, () => this.readDelivery(db, eventId, listenerName));
		} catch (error) {
			return rejected(error);
		}
	}

	private observationOwner(db: SelectedSession): SqlOutboxOwner {
		try {
			assertOwnedSession(this.context.owner, db);

			return this.context.owner;
		} catch (error) {
			if (
				!this.context.operationsOwner ||
				!(error instanceof PersistenceError) ||
				error.code !== 'DATABASE_TRANSACTION_SCOPE'
			) {
				throw error;
			}

			assertOwnedSession(this.context.operationsOwner, db);

			return this.context.operationsOwner;
		}
	}

	private async readDelivery(
		db: SelectedSession,
		eventId: string,
		listenerName: string,
	): Promise<OutboxDeliverySnapshot | null> {
		const [row] = await sql<{
			status: string;
			attempts: number | string;
			max_attempts: number | string;
		}>(
			db,
			`SELECT status, attempts, max_attempts FROM strata_outbox_delivery WHERE event_id = $1 AND listener_name = $2 LIMIT 1`,
			[eventId, listenerName],
		);

		if (!row) {
			return null;
		}

		const { attempts, maxAttempts } = deliveryAttempts(row);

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

	/** Bounded operator view over the configured operations scope, with safe diagnostics only. */
	listFailed(limit = 50): Promise<readonly FailedOutboxDelivery[]> {
		try {
			this.context.assertIdle();

			if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_FAILED_OUTBOX_DELIVERIES) {
				throw new RangeError(
					`Failed outbox limit must be between 1 and ${MAX_FAILED_OUTBOX_DELIVERIES}.`,
				);
			}
		} catch (error) {
			return rejected(error);
		}

		return this.context.privileged('failed', async (db) => {
			const rows = await sql<{
				event_id: string;
				listener_name: string;
				attempts: number | string;
				max_attempts: number | string;
				error_code: string | null;
			}>(
				db,
				`SELECT event_id, listener_name, attempts, max_attempts, error_code
        FROM strata_outbox_delivery WHERE status = 'failed'
        ORDER BY available_at DESC, event_id DESC, listener_name DESC
        LIMIT $1`,
				[limit],
			);

			return rows.map((row) => ({
				eventId: identifier(row.event_id, 64),
				listenerName: identifier(row.listener_name, 128),
				...deliveryAttempts(row),
				errorCode: isDeliveryFailureCode(row.error_code) ? row.error_code : null,
			}));
		});
	}

	/** Delete retained events only after all of their deliveries have completed and aged out. */
	pruneCompleted(retentionDays = 7, limit = 1_000): Promise<number> {
		try {
			this.context.assertIdle();

			if (!Number.isSafeInteger(retentionDays) || retentionDays < 1 || retentionDays > 36_500) {
				throw new RangeError('Outbox retention must be between 1 and 36500 days.');
			}

			if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1_000) {
				throw new RangeError('Outbox prune limit must be between 1 and 1000 events.');
			}
		} catch (error) {
			return rejected(error);
		}

		return this.context.privileged('prune', async (db) => {
			const deleted = await sql<{ id: string }>(
				db,
				`WITH age AS (
          SELECT ${DATABASE_NOW} - $1::bigint AS cutoff
        ), candidates AS (
          SELECT event.id FROM strata_outbox_event AS event
          WHERE event.created_at < (SELECT cutoff FROM age) AND EXISTS (
            SELECT 1 FROM strata_outbox_delivery AS delivery WHERE delivery.event_id = event.id
          ) AND NOT EXISTS (
            SELECT 1 FROM strata_outbox_delivery AS delivery WHERE delivery.event_id = event.id
              AND (delivery.status <> 'completed' OR delivery.completed_at IS NULL OR delivery.completed_at >= (SELECT cutoff FROM age))
          )
          ORDER BY event.created_at, event.id LIMIT $2 FOR UPDATE OF event SKIP LOCKED
        )
        DELETE FROM strata_outbox_event AS event USING candidates
        WHERE event.id = candidates.id RETURNING event.id`,
				[retentionDays * 86_400_000, limit],
			);

			return deleted.length;
		});
	}

	/** The due deliveries whose listener is not registered: no worker of this application takes them. */
	listUnregistered(): Promise<readonly UnregisteredOutboxDeliveries[]> {
		try {
			this.context.assertIdle();
		} catch (error) {
			return rejected(error);
		}

		return unregisteredDeliveries(this.context);
	}

	/**
	 * Operator operation: retains the event and atomically makes one failed delivery eligible.
	 * Refuses a listener that is not registered for the event, since no worker would run it.
	 */
	retry(eventId: string, listenerName: string): Promise<boolean> {
		try {
			this.context.assertIdle();
			identifier(eventId, 64);
			identifier(listenerName, 128);
		} catch (error) {
			return rejected(error);
		}

		const { listeners } = this.context;

		return this.context.privileged('retry', async (db) => {
			const [event] = await sql<{ name: string }>(
				db,
				'SELECT name FROM strata_outbox_event WHERE id = $1',
				[eventId],
			);

			if (event && listeners.get(listenerName)?.event !== event.name) {
				throw new Error(
					`No listener "${listenerName}" is registered for "${event.name}". Registered: ${[...listeners.keys()].join(', ') || 'none'}.`,
				);
			}

			const changed = await sql(
				db,
				`UPDATE strata_outbox_delivery SET status = 'pending', attempts = 0, available_at = ${DATABASE_NOW},
        lease_token = NULL, lease_until = NULL, completed_at = NULL, error_code = NULL, error_message = NULL
        WHERE event_id = $1 AND listener_name = $2 AND status = 'failed' RETURNING event_id`,
				[eventId, listenerName],
			);

			return changed.length > 0;
		});
	}

	/**
	 * Operator operation: deletes what is left to deliver to one listener, of one event or of all,
	 * then the events without a delivery. It keeps a delivery that a worker is running, and one of
	 * a registered listener unless it has failed. Completed deliveries belong to `pruneCompleted`.
	 */
	async forget(listenerName: string, eventId?: string): Promise<ForgottenOutboxDeliveries> {
		this.context.assertIdle();
		identifier(listenerName, 128);

		if (eventId !== undefined) {
			identifier(eventId, 64);
		}

		const registeredFor = this.context.listeners.get(listenerName)?.event ?? null;

		const selection = [listenerName, eventId ?? null];

		let forgotten = 0;

		for (let batch = -1; batch !== 0; forgotten += batch) {
			batch = await this.context.privileged('forget', (db) =>
				forgetBatch(db, [...selection, registeredFor]),
			);
		}

		const [kept] = await this.context.privileged('forget', (db) =>
			sql<{ running: number; registered: number }>(
				db,
				`SELECT count(*) FILTER (WHERE ${RUNNING})::integer AS running,
					count(*) FILTER (WHERE NOT ${RUNNING})::integer AS registered FROM ${UNFINISHED}`,
				selection,
			),
		);

		return { forgotten, running: kept?.running ?? 0, registered: kept?.registered ?? 0 };
	}
}

export { MAX_FAILED_OUTBOX_DELIVERIES, OutboxOperations };
