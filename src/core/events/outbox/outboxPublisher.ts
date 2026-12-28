import { assertOwnedSession } from '../../database/ormInternal';
import { upsertSuffix } from '../../database/querySql';
import type { TransactionSession } from '../../database/session';
import { stringifyForStorage } from '../../runtime/storedValues';
import { currentTraceparent } from '../../tracing/traceContext';

import type { OutboxContext } from './outboxContext';
import { DATABASE_NOW, identifier, ownField, positiveInteger, rejected, sql } from './support';

type Publication = {
	workspaceId: number | null;
	id?: string;
	version?: number;
	traceparent: string | null;
};

type PublishOptions = Readonly<{
	/** Optional assertion; the immutable transaction supplies the persisted workspace id. */
	workspaceId?: number | null;
	id?: string;
	version?: number;
}>;

/** Writes durable events and their delivery rows inside the publisher's own transaction. */
class OutboxPublisher {
	constructor(private readonly context: OutboxContext) {}

	publish(
		db: TransactionSession,
		name: string,
		payload: unknown,
		options: PublishOptions = {},
	): Promise<string> {
		try {
			const origin = assertOwnedSession(this.context.owner, db, true);

			const workspaceId = origin.workspace?.id ?? null;

			if (!options || typeof options !== 'object' || Array.isArray(options)) {
				throw new TypeError('Invalid outbox declaration.');
			}

			if ('workspaceId' in options) {
				const declared = ownField(options, 'workspaceId');

				const expected = declared === null ? null : positiveInteger(declared, 'workspaceId');

				if (expected !== workspaceId) {
					throw new Error('Outbox publication workspace must match its immutable execution.');
				}
			}

			const copied = {
				workspaceId,
				id: options.id,
				version: options.version,
				traceparent: currentTraceparent() ?? null,
			};

			return db.transaction((child) => this.persist(child, name, payload, copied));
		} catch (error) {
			return rejected(error);
		}
	}

	private async persist(
		db: TransactionSession,
		name: string,
		payload: unknown,
		options: Publication,
	): Promise<string> {
		assertOwnedSession(this.context.owner, db, true);
		identifier(name, 128);
		const id = identifier(options.id ?? crypto.randomUUID(), 64);

		const version = positiveInteger(options.version ?? 1, 'version');

		const serialized = stringifyForStorage(payload, 'the outbox');

		if (
			serialized === undefined ||
			new TextEncoder().encode(serialized).byteLength > this.context.maxPayloadBytes
		) {
			throw new Error('Invalid or oversized durable payload.');
		}

		const listeners = [...this.context.listeners.values()]
			.filter((listener) => listener.event === name)
			.map((listener) => listener.name);

		if (listeners.length === 0) {
			throw new Error('No durable listeners registered for this event.');
		}

		const workspaceId = options.workspaceId;

		if (workspaceId !== null) {
			positiveInteger(workspaceId, 'workspaceId');
		}

		// Two statements: the row-level policy of the delivery table looks up the stored event.
		const [created] = await sql<{ created_at: number }>(
			db,
			`INSERT INTO strata_outbox_event (id, name, version, workspace_id, payload, traceparent, created_at)
      VALUES ($1, $2, $3, $4, $5, $6, ${DATABASE_NOW})${upsertSuffix(['id'], [])} RETURNING created_at`,
			[id, name, version, workspaceId, serialized, options.traceparent],
		);

		if (created) {
			await sql(
				db,
				`INSERT INTO strata_outbox_delivery (event_id, listener_name, status, max_attempts, available_at)
      SELECT $1, listener, 'pending', $2, $3 FROM unnest($4::text[]) AS listener`,
				[id, this.context.maxAttempts, created.created_at, listeners],
			);

			return id;
		}

		// A duplicate cannot retroactively add listeners to the original delivery snapshot.
		const [existing] = await sql<{ same: boolean }>(
			db,
			`SELECT name = $2 AND version = $3 AND workspace_id IS NOT DISTINCT FROM $4::bigint AND payload = $5 AS same
      FROM strata_outbox_event WHERE id = $1`,
			[id, name, version, workspaceId, serialized],
		);

		if (!existing?.same) {
			throw new Error('Conflicting durable event ID.');
		}

		return id;
	}
}

export { OutboxPublisher, type PublishOptions };
