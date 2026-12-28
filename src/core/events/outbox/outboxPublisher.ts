import { assertOwnedSession } from '../../database/ormInternal';
import { upsertSuffix } from '../../database/querySql';
import type { TransactionSession } from '../../database/session';
import { stringifyForStorage } from '../../runtime/storedValues';
import { currentTraceparent } from '../../tracing/traceContext';

import type { OutboxContext } from './outboxContext';
import { DATABASE_NOW, identifier, ownField, positiveInteger, rejected, sql } from './support';
import type { EventRow } from './types';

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

	hasListener(name: string, event?: string): boolean {
		const listener = this.context.listeners.get(name);

		return listener !== undefined && (event === undefined || listener.event === event);
	}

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

		const listeners = [...this.context.listeners.values()].filter(
			(listener) => listener.event === name,
		);

		if (listeners.length === 0) {
			throw new Error('No durable listeners registered for this event.');
		}

		const workspaceId = options.workspaceId;

		if (workspaceId !== null) {
			positiveInteger(workspaceId, 'workspaceId');
		}

		const token = crypto.randomUUID();

		await sql(
			db,
			`INSERT INTO strata_outbox_event (id, name, version, workspace_id, payload, traceparent, created_at, publication_token)
      VALUES ($1, $2, $3, $4, $5, $6, ${DATABASE_NOW}, $7)${upsertSuffix(['id'], [])}`,
			[id, name, version, workspaceId, serialized, options.traceparent, token],
		);
		const [existing] = await sql<EventRow>(db, `SELECT * FROM strata_outbox_event WHERE id = $1`, [
			id,
		]);

		if (
			!existing ||
			existing.name !== name ||
			Number(existing.version) !== version ||
			(existing.workspace_id === null ? null : Number(existing.workspace_id)) !== workspaceId ||
			existing.payload !== serialized
		) {
			throw new Error('Conflicting durable event ID.');
		}

		// A duplicate cannot retroactively add listeners to the original delivery snapshot.
		if (existing.publication_token !== token) {
			return id;
		}

		for (const listener of listeners) {
			await sql(
				db,
				`INSERT INTO strata_outbox_delivery (event_id, listener_name, status, max_attempts, available_at)
        VALUES ($1, $2, $3, $4, $5)`,
				[id, listener.name, 'pending', this.context.maxAttempts, existing.created_at],
			);
		}

		return id;
	}
}

export { OutboxPublisher, type PublishOptions };
