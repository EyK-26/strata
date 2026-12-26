import { assertOwnedSession } from '../../database/ormInternal';
import type { TransactionSession } from '../../database/session';
import { stringifyForStorage } from '../../runtime/storedValues';
import { currentTraceparent } from '../../tracing/traceContext';

import type { OutboxContext } from './outboxContext';
import {
	clock,
	identifier,
	ownField,
	placeholders,
	positiveInteger,
	rejected,
	sql,
} from './support';
import type { EventRow } from './types';

type Publication = {
	tenantId: number | null;
	id?: string;
	version?: number;
	traceparent: string | null;
};

type PublishOptions = Readonly<{
	/** Optional assertion; the immutable transaction supplies the persisted tenant id. */
	tenantId?: number | null;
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

			const tenantId = origin.tenant?.id ?? null;

			if (!options || typeof options !== 'object' || Array.isArray(options)) {
				throw new TypeError('Invalid outbox declaration.');
			}

			if ('tenantId' in options) {
				const declared = ownField(options, 'tenantId');

				const expected = declared === null ? null : positiveInteger(declared, 'tenantId');

				if (expected !== tenantId) {
					throw new Error('Outbox publication tenant must match its immutable execution.');
				}
			}

			const copied = {
				tenantId,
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

		const tenantId = options.tenantId;

		if (tenantId !== null) {
			positiveInteger(tenantId, 'tenantId');
		}

		const token = crypto.randomUUID();

		const now = await clock(db);

		await sql(
			db,
			`INSERT INTO strata_outbox_event (id, name, version, tenant_id, payload, traceparent, created_at, publication_token)
      VALUES (${placeholders(db, 8).join(', ')})${db.dialect.upsertSuffix(['id'], [])}`,
			[id, name, version, tenantId, serialized, options.traceparent, now, token],
		);
		const [existing] = await sql<EventRow>(
			db,
			`SELECT * FROM strata_outbox_event WHERE id = ${placeholders(db, 1)[0]}`,
			[id],
		);

		if (
			!existing ||
			existing.name !== name ||
			Number(existing.version) !== version ||
			(existing.tenant_id === null ? null : Number(existing.tenant_id)) !== tenantId ||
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
        VALUES (${placeholders(db, 5).join(', ')})`,
				[id, listener.name, 'pending', this.context.maxAttempts, now],
			);
		}

		return id;
	}
}

export { OutboxPublisher, type PublishOptions };
