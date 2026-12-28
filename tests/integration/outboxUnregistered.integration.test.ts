import { expect, test } from 'bun:test';

import type { DurableListener, SqlOutbox } from '#core/events/outbox/index';
import { Logger, runWithLogger } from '#core/logging/logger';

import { DATABASE_NOW } from '../../src/core/events/outbox/support';
import { isolatedConnection, withIsolatedPostgres } from '../helpers/isolatedPostgres';
import { sessionSql } from '../helpers/nativePersistenceApplication';
import { type OutboxFixture, withOutboxes } from '../helpers/outboxApplication';

const HOUR_MS = 3_600_000;

const listener = (name: string, handle = async () => {}): DurableListener => ({
	name,
	event: 'orders.created',
	handle,
});

/** An outbox with the one listener `receipt` for `orders.created`. */
function withOutbox(
	work: (outbox: SqlOutbox, fixture: OutboxFixture) => Promise<void>,
	handle?: () => Promise<void>,
) {
	return withIsolatedPostgres(
		(database) =>
			withOutboxes(
				[{ listeners: [listener('receipt', handle)] }],
				async (fixture) => {
					const [outbox] = fixture.outboxes;

					if (!outbox) {
						throw new Error('Missing outbox');
					}

					await work(outbox, fixture);
				},
				{ connection: isolatedConnection(database, 3) },
			),
		'outbox_waiting',
	);
}

interface StoredDelivery {
	readonly status?: 'pending' | 'processing' | 'failed' | 'completed';
	readonly event?: string;
	/** Milliseconds since it became due; negative while it is not. */
	readonly dueFor?: number;
	/** Milliseconds the lease of a processing delivery still has. */
	readonly lease?: number;
}

/** Store one delivery as another release of the application left it. */
async function store(
	{ db }: OutboxFixture,
	id: string,
	listenerName: string,
	{ status = 'pending', event = 'orders.created', dueFor = 1, lease }: StoredDelivery = {},
): Promise<void> {
	await db.unsafe(
		`INSERT INTO strata_outbox_event VALUES ($1, $2, 1, NULL, '{}', 1, 'token') ON CONFLICT DO NOTHING`,
		[id, event],
	);
	await db.unsafe(
		`INSERT INTO strata_outbox_delivery (event_id, listener_name, status, max_attempts, available_at, lease_until)
		VALUES ($1, $2, $3, 5, ${DATABASE_NOW} - $4::bigint, ${DATABASE_NOW} + $5::bigint)`,
		[id, listenerName, status, dueFor, lease ?? null],
	);
}

const stored = async ({ db }: OutboxFixture) =>
	(
		await db.unsafe<{ id: string; listener_name: string | null }>(
			`SELECT event.id, delivery.listener_name FROM strata_outbox_event AS event
			LEFT JOIN strata_outbox_delivery AS delivery ON delivery.event_id = event.id ORDER BY 1, 2`,
		)
	).map(({ id, listener_name }) => `${id} ${listener_name}`);

test('due deliveries of listeners that are not registered are counted by listener and event', () =>
	withOutbox(async (outbox, fixture) => {
		await store(fixture, 'old', 'removed', { dueFor: 5 * HOUR_MS });
		await store(fixture, 'new', 'removed');
		await store(fixture, 'abandoned', 'removed', { status: 'processing', lease: -1 });
		await store(fixture, 'renamed-event', 'receipt', { event: 'orders.placed' });
		// None of these waits for a listener that is missing.
		await store(fixture, 'registered', 'receipt');
		await store(fixture, 'later', 'removed', { dueFor: -HOUR_MS });
		await store(fixture, 'running', 'removed', { status: 'processing', lease: HOUR_MS });
		await store(fixture, 'failed', 'removed', { status: 'failed' });
		await store(fixture, 'completed', 'removed', { status: 'completed' });

		const [first, second, ...rest] = await outbox.listUnregistered();

		expect(first).toEqual({
			listenerName: 'removed',
			event: 'orders.created',
			count: 3,
			oldestAgeMs: expect.any(Number),
		});
		expect(first?.oldestAgeMs).toBeGreaterThanOrEqual(5 * HOUR_MS);
		expect(second).toMatchObject({ listenerName: 'receipt', event: 'orders.placed', count: 1 });
		expect(rest).toEqual([]);
	}));

test('a retry refuses a listener that is not registered for the event and names those that are', () =>
	withOutbox(async (outbox, fixture) => {
		await store(fixture, 'removed-listener', 'removed', { status: 'failed' });
		await store(fixture, 'renamed-event', 'receipt', { status: 'failed', event: 'orders.placed' });

		await expect(outbox.retry('removed-listener', 'removed')).rejects.toThrow(
			'No listener "removed" is registered for "orders.created". Registered: receipt.',
		);
		await expect(outbox.retry('renamed-event', 'receipt')).rejects.toThrow(
			'No listener "receipt" is registered for "orders.placed". Registered: receipt.',
		);
		expect((await fixture.delivery()).map(({ status }) => status)).toEqual(['failed', 'failed']);
	}));

test('forgetting one delivery deletes it, and its event once no delivery is left', () =>
	withOutbox(async (outbox, fixture) => {
		await store(fixture, 'shared', 'removed');
		await store(fixture, 'shared', 'other');
		await store(fixture, 'untouched', 'removed');

		const one = { forgotten: 1, running: 0, registered: 0 };

		expect(await outbox.forget('removed', 'shared')).toEqual(one);
		expect(await stored(fixture)).toEqual(['shared other', 'untouched removed']);
		expect(await outbox.forget('other', 'shared')).toEqual(one);
		expect(await stored(fixture)).toEqual(['untouched removed']);
		expect(await outbox.forget('other', 'shared')).toEqual({ ...one, forgotten: 0 });
	}));

test('forgetting a listener keeps what runs, what is completed and what a worker will deliver', () =>
	withOutbox(async (outbox, fixture) => {
		await store(fixture, 'a-running', 'removed', { status: 'processing', lease: HOUR_MS });
		await store(fixture, 'b-completed', 'removed', { status: 'completed' });
		await store(fixture, 'c-abandoned', 'removed', { status: 'processing', lease: -1 });
		await store(fixture, 'd-failed', 'removed', { status: 'failed' });
		await store(fixture, 'e-later', 'removed', { dueFor: -HOUR_MS });
		await store(fixture, 'f-pending', 'receipt');
		await store(fixture, 'g-failed', 'receipt', { status: 'failed' });
		await store(fixture, 'h-renamed', 'receipt', { event: 'orders.placed' });

		expect(await outbox.forget('removed')).toEqual({ forgotten: 3, running: 1, registered: 0 });
		expect(await outbox.forget('receipt')).toEqual({ forgotten: 2, running: 0, registered: 1 });
		expect(await stored(fixture)).toEqual([
			'a-running removed',
			'b-completed removed',
			'f-pending receipt',
		]);
	}));

test('forgetting a listener goes on until none of its deliveries is left', () =>
	withOutbox(async (outbox, fixture) => {
		await fixture.db.unsafe(
			"INSERT INTO strata_outbox_event SELECT 'event-' || n, 'orders.created', 1, NULL, '{}', 1, 't' FROM generate_series(1, 1001) n",
		);
		await fixture.db.unsafe(
			"INSERT INTO strata_outbox_delivery (event_id, listener_name, status, max_attempts, available_at) SELECT id, 'removed', 'pending', 5, 1 FROM strata_outbox_event",
		);

		expect((await outbox.forget('removed')).forgotten).toBe(1001);
		expect(await stored(fixture)).toEqual([]);
	}));

test('the last two deliveries of an event, forgotten at once, take the event with them', () =>
	withOutbox(async (outbox, fixture) => {
		await store(fixture, 'shared', 'removed');
		await store(fixture, 'shared', 'other');

		const held = Promise.withResolvers<void>();

		// Both wait for the event before either has deleted its delivery.
		const holding = fixture.transaction(async (selected) => {
			const holder = sessionSql(selected);

			await holder.unsafe('SELECT 1 FROM strata_outbox_event FOR UPDATE');
			held.resolve();

			for (let waiting = 0; waiting < 2;) {
				const [row] = await holder.unsafe<{ waiting: number }>(
					`SELECT count(*)::integer AS waiting FROM pg_stat_activity
					WHERE datname = current_database() AND wait_event_type = 'Lock'`,
				);

				waiting = row?.waiting ?? 0;
			}
		});

		await held.promise;
		await Promise.all([
			outbox.forget('removed', 'shared'),
			outbox.forget('other', 'shared'),
			holding,
		]);
		expect(await stored(fixture)).toEqual([]);
	}));

test('a worker says once at its start what waits for more than an hour, and leaves it alone', async () => {
	const logs: string[] = [];

	const logger = new Logger('outbox', { sink: { write: (line) => void logs.push(line) } });

	const stop = new AbortController();

	await withOutbox(
		async (outbox, fixture) => {
			await store(fixture, 'old', 'removed', { dueFor: HOUR_MS });
			await store(fixture, 'new', 'renamed', { dueFor: HOUR_MS - 60_000 });
			await store(fixture, 'due', 'receipt');

			// The worker ends with the check it made, which a stop would cut short.
			const checked = Promise.withResolvers<void>();

			fixture.faults.beforeInvoke = ({ actor }) => {
				if (actor?.kind === 'system' && actor.policy === 'outbox.claim') {
					return checked.promise;
				}
			};
			const running = runWithLogger(logger, () =>
				outbox.work({ signal: stop.signal, concurrency: 2 }),
			);

			while (logs.length === 0) {
				await Bun.sleep(5);
			}

			checked.resolve();
			await running;
			expect(logs.map((line) => JSON.parse(line))).toEqual([
				expect.objectContaining({
					level: 'warn',
					message: 'Outbox deliveries wait for listeners that are not registered',
					listeners: [{ listenerName: 'removed', event: 'orders.created', count: 1 }],
				}),
			]);
			expect(
				await fixture.db.unsafe(
					'SELECT listener_name, status, attempts FROM strata_outbox_delivery ORDER BY 1',
				),
			).toEqual([
				{ listener_name: 'receipt', status: 'completed', attempts: 1 },
				{ listener_name: 'removed', status: 'pending', attempts: 0 },
				{ listener_name: 'renamed', status: 'pending', attempts: 0 },
			]);
		},
		async () => stop.abort(),
	);
});

test('a worker delivers when it cannot read what waits for other listeners', async () => {
	const stop = new AbortController();

	await withOutbox(
		async (outbox, fixture) => {
			fixture.faults.beforeBegin = (policy) =>
				policy === 'outbox.unregistered' ? new Error('refused') : undefined;
			await fixture.publish(outbox);
			await outbox.work({ signal: stop.signal });
			expect((await fixture.delivery())[0]?.status).toBe('completed');
		},
		async () => stop.abort(),
	);
});
