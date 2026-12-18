import { PersistenceError } from '@getstrata/core/database/errors';

import { assertOwnedSession, runOwnedSession } from '#strata-orm-internal';

import type { SelectedSession } from '../../contracts/persistence';

import { isDeliveryFailureCode } from './diagnostics';
import type { OutboxContext } from './outboxContext';
import { clock, identifier, placeholders, rejected, sql } from './support';
import type { FailedOutboxDelivery, OutboxDeliverySnapshot, SqlOutboxOwner } from './types';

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

/** Observation and operator commands: delivery status, failed list, prune and replay. */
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
		const p = placeholders(db, 2);

		const [row] = await sql<{
			status: string;
			attempts: number | string;
			max_attempts: number | string;
		}>(
			db,
			`SELECT status, attempts, max_attempts FROM strata_outbox_delivery WHERE event_id = ${p[0]} AND listener_name = ${p[1]} LIMIT 1`,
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
        LIMIT ${db.dialect.placeholder(1)}`,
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
			const cutoff = (await clock(db)) - retentionDays * 86_400_000;

			const [cutoffParameter, limitParameter] = placeholders(db, 2);

			const deleted = await sql<{ id: string }>(
				db,
				`WITH candidates AS (
          SELECT event.id FROM strata_outbox_event AS event
          WHERE event.created_at < ${cutoffParameter} AND EXISTS (
            SELECT 1 FROM strata_outbox_delivery AS delivery WHERE delivery.event_id = event.id
          ) AND NOT EXISTS (
            SELECT 1 FROM strata_outbox_delivery AS delivery WHERE delivery.event_id = event.id
              AND (delivery.status <> 'completed' OR delivery.completed_at IS NULL OR delivery.completed_at >= ${cutoffParameter})
          )
          ORDER BY event.created_at, event.id LIMIT ${limitParameter} FOR UPDATE OF event SKIP LOCKED
        )
        DELETE FROM strata_outbox_event AS event USING candidates
        WHERE event.id = candidates.id RETURNING event.id`,
				[cutoff, limit],
			);

			return deleted.length;
		});
	}

	/** Operator operation: retains the event and atomically makes one failed delivery eligible. */
	replay(eventId: string, listenerName: string): Promise<boolean> {
		try {
			this.context.assertIdle();
			identifier(eventId, 64);
			identifier(listenerName, 128);
		} catch (error) {
			return rejected(error);
		}

		const { coordinator } = this.context;

		return coordinator.invoke(
			{ kind: 'command', actor: { kind: 'system', policy: 'outbox.replay-operation' } },
			(ports) => {
				assertOwnedSession(coordinator, ports.database);
				identifier(eventId, 64);
				identifier(listenerName, 128);

				return this.context.privileged('replay', async (db) => {
					const now = await clock(db);

					const p = placeholders(db, 3);

					const changed = await sql<{ event_id: string }>(
						db,
						`UPDATE strata_outbox_delivery SET status = 'pending', attempts = 0, available_at = ${p[0]},
        lease_token = NULL, lease_until = NULL, completed_at = NULL, error_code = NULL, error_message = NULL
        WHERE event_id = ${p[1]} AND listener_name = ${p[2]} AND status = 'failed' RETURNING event_id`,
						[now, eventId, listenerName],
					);

					return changed.length > 0;
				});
			},
		);
	}
}

export { MAX_FAILED_OUTBOX_DELIVERIES, OutboxOperations };
