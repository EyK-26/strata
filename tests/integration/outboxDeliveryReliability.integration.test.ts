import { expect, test } from 'bun:test';

import { SQL } from 'bun';

import { DB } from '#core/database/model';
import { defineModel, field } from '#core/database/modelAuthoring';
import type { DurableListener } from '#core/events/outbox/index';

import { postgresUrlOptions } from '../../src/core/database/postgresNative';
import { isolatedConnection, withIsolatedPostgres } from '../helpers/isolatedPostgres';
import { withOutboxes } from '../helpers/outboxApplication';

const listener = (name: string, handle: DurableListener['handle']): DurableListener => ({
	name,
	event: 'orders.created',
	handle,
});

test('ordinary durable listeners select models in a fresh execution and may transact', async () => {
	class Receipt extends defineModel({
		table: 'durable_receipts',
		fields: { id: field.number(), label: field.string() },
	}) {
		static $fillable = ['label'] as const;
		static $timestamps = false;
	}

	await withOutboxes(
		[
			{
				listeners: [
					listener('receipt', (event) =>
						DB.transaction(async () => {
							await Receipt.create({ label: event.id });
						}),
					),
				],
			},
		],
		async (fixture) => {
			const [outbox] = fixture.outboxes;

			if (!outbox) {
				throw new Error('Missing fixture coordinator');
			}

			await fixture.db.unsafe('CREATE TABLE durable_receipts (id SERIAL PRIMARY KEY, label TEXT)');
			await fixture.publish(outbox, 'receipt-id');
			expect(await outbox.processNext()).toBe(true);
			expect(await fixture.db.unsafe('SELECT label FROM durable_receipts')).toEqual([
				{ label: 'receipt-id' },
			]);
			expect(() => Receipt.query()).toThrow('active model scope');
		},
		{ models: [Receipt] },
	);
});

test('outbox stores safe diagnostics for a retryable failure and clears them after success', async () => {
	const secret = 'private-provider-token';

	await withOutboxes(
		[
			{
				listeners: [
					listener('receipt', async () => {
						throw new Error(secret.repeat(10_000));
					}),
				],
			},
			{ listeners: [listener('receipt', async () => {})] },
		],
		async (fixture) => {
			const [failing, healthy] = fixture.outboxes;

			if (!failing || !healthy) {
				throw new Error('Missing fixture coordinators');
			}

			await fixture.publish(failing, 'safe-diagnostics', { secret });
			expect(await failing.processNext()).toBe(true);
			const [failed] = await fixture.db.unsafe<{
				status: string;
				attempts: number;
				error_code: string;
				error_message: string;
			}>('SELECT status, attempts, error_code, error_message FROM strata_outbox_delivery');

			expect(failed).toMatchObject({
				status: 'pending',
				attempts: 1,
				error_code: 'listener_failed',
			});
			expect(failed?.error_message).toBe('Durable listener execution failed.');
			expect(JSON.stringify(failed)).not.toContain(secret);
			expect(await failing.replay('safe-diagnostics', 'receipt')).toBe(false);
			await fixture.db.unsafe('UPDATE strata_outbox_delivery SET available_at=0');
			expect(await healthy.processNext()).toBe(true);
			expect(
				await fixture.db.unsafe(
					'SELECT status, error_code, error_message FROM strata_outbox_delivery',
				),
			).toEqual([{ status: 'completed', error_code: null, error_message: null }]);
			expect(await healthy.replay('safe-diagnostics', 'receipt')).toBe(false);
		},
	);
});

test('workers leave pending and expired deliveries for unregistered listener/event pairs untouched', async () => {
	const seen: string[] = [];

	const old = listener('old', async () => {
		seen.push('old');
	});

	const next = listener('next', async () => {
		seen.push('next');
	});

	await withOutboxes(
		[
			{ listeners: [old, next] },
			{ listeners: [old] },
			{ listeners: [next] },
			{ listeners: [{ ...old, event: 'different.event' }] },
			{ listeners: [] },
		],
		async (fixture) => {
			const [publisher, oldWorker, nextWorker, mismatch, empty] = fixture.outboxes;

			if (!publisher || !oldWorker || !nextWorker || !mismatch || !empty) {
				throw new Error('Missing fixture coordinators');
			}

			await fixture.publish(publisher, 'rolling-deploy');
			expect(await mismatch.processNext()).toBe(false);
			expect(await empty.processNext()).toBe(false);
			expect(await oldWorker.processNext()).toBe(true);
			expect(await oldWorker.processNext()).toBe(false);
			expect(await fixture.inspect(nextWorker, 'rolling-deploy', 'next')).toMatchObject({
				status: 'pending',
				attempts: 0,
			});
			await fixture.db.unsafe(
				"UPDATE strata_outbox_delivery SET status='processing',attempts=2,lease_until=0,lease_token='dead' WHERE listener_name='next'",
			);
			expect(await oldWorker.processNext()).toBe(false);
			expect(await fixture.inspect(nextWorker, 'rolling-deploy', 'next')).toMatchObject({
				status: 'processing',
				attempts: 2,
			});
			expect(await nextWorker.processNext()).toBe(true);
			expect(seen).toEqual(['old', 'next']);
			expect(await fixture.inspect(nextWorker, 'rolling-deploy', 'next')).toMatchObject({
				status: 'completed',
				attempts: 3,
			});
		},
	);
});

test('invalid stored payloads fail once and concurrent replay truthfully reports one transition', async () => {
	let handled = 0;

	await withOutboxes(
		[
			{
				listeners: [
					listener('receipt', async () => {
						handled++;
					}),
				],
			},
		],
		async (fixture) => {
			const outbox = fixture.outboxes[0];

			if (!outbox) {
				throw new Error('Missing fixture coordinator');
			}

			expect(await outbox.replay('absent', 'receipt')).toBe(false);
			await fixture.publish(outbox, 'invalid-payload');
			await fixture.db.unsafe('UPDATE strata_outbox_event SET payload=$1', ['{"secret":"not-json']);
			expect(await outbox.processNext()).toBe(true);
			expect(await outbox.processNext()).toBe(false);
			expect(handled).toBe(0);
			expect((await fixture.delivery())[0]).toMatchObject({
				status: 'failed',
				attempts: 1,
				error_code: 'invalid_payload',
			});
			await fixture.db.unsafe("UPDATE strata_outbox_event SET payload='{}'");
			const replayed = await Promise.all([
				outbox.replay('invalid-payload', 'receipt'),
				outbox.replay('invalid-payload', 'receipt'),
			]);

			expect(replayed.sort()).toEqual([false, true]);
			expect(
				await fixture.db.unsafe(
					'SELECT status, attempts, error_code, error_message FROM strata_outbox_delivery',
				),
			).toEqual([{ status: 'pending', attempts: 0, error_code: null, error_message: null }]);
			expect(await outbox.processNext()).toBe(true);
			expect(handled).toBe(1);
		},
	);
});

test('unresolved tenant and invalid event metadata become permanent failures without listener admission', async () => {
	let handled = 0;

	await withOutboxes(
		[
			{
				resolveTenant: async () => null,
				listeners: [
					listener('receipt', async () => {
						handled++;
					}),
				],
			},
		],
		async (fixture) => {
			const outbox = fixture.outboxes[0];

			if (!outbox) {
				throw new Error('Missing fixture coordinator');
			}

			await fixture.publish(outbox, 'missing-tenant', {}, 42);
			expect(await outbox.processNext()).toBe(true);
			expect((await fixture.delivery())[0]).toMatchObject({
				status: 'failed',
				attempts: 1,
				error_code: 'tenant_unresolved',
			});
			await fixture.publish(outbox, 'invalid-tenant', {}, 42);
			await fixture.db.unsafe(
				"UPDATE strata_outbox_event SET tenant_id=-1 WHERE id='invalid-tenant'",
			);
			expect(await outbox.processNext()).toBe(true);
			expect(
				await fixture.db.unsafe<{ error_code: string }>(
					"SELECT error_code FROM strata_outbox_delivery WHERE event_id='invalid-tenant'",
				),
			).toEqual([{ error_code: 'invalid_event' }]);
			expect(await outbox.processNext()).toBe(false);
			expect(handled).toBe(0);
		},
	);
});

test('an idle worker can recover when a claim exhausts its transient retry budget', async () => {
	await withOutboxes([{ listeners: [listener('receipt', async () => {})] }], async (fixture) => {
		const [worker] = fixture.outboxes;

		if (!worker) {
			throw new Error('Missing worker.');
		}

		const controller = new AbortController();

		const recovered = Promise.withResolvers<void>();

		let claims = 0;

		fixture.faults.beforeBegin = (policy) => {
			if (policy !== 'outbox.claim') {
				return undefined;
			}

			claims++;

			if (claims <= 6) {
				return Object.assign(new Error('Claim aborted.'), {
					code: 'ERR_POSTGRES_SERVER_ERROR',
					errno: '40001',
				});
			}

			recovered.resolve();

			return undefined;
		};
		const running = worker.work({ signal: controller.signal, pollMs: 5 });

		try {
			await Promise.race([recovered.promise, running]);
			expect(claims).toBeGreaterThan(6);
			expect(controller.signal.aborted).toBe(false);
		} finally {
			controller.abort();
			await running;
		}
	});
});

test('a worker rejects an admin event-name correction committed between eligibility and event reads', () =>
	withIsolatedPostgres(async (database) => {
		const admin = new SQL({ ...postgresUrlOptions(database.url), max: 1 });

		let handled = 0;

		let corrected = false;

		const receipt = listener('receipt', async () => {
			handled++;
		});

		try {
			await admin.unsafe(
				`ALTER DATABASE "${database.name}" SET default_transaction_isolation TO 'read committed'`,
			);
			await withOutboxes(
				[{ listeners: [receipt] }],
				async (fixture) => {
					const worker = fixture.outboxes[0];

					if (!worker) {
						throw new Error('Missing worker');
					}

					expect(
						await fixture.db.unsafe(
							"SELECT current_setting('default_transaction_isolation') AS isolation",
						),
					).toEqual([{ isolation: 'read committed' }]);
					await fixture.publish(worker, 'corrected-event');
					fixture.faults.afterExecute = async (policy, { text }, rows) => {
						if (
							!corrected &&
							policy === 'outbox.claim' &&
							rows.length === 1 &&
							text.startsWith('SELECT event_id, listener_name') &&
							text.includes("status = 'pending'")
						) {
							// A separate admin connection commits a real row update; observed rows stay native.
							await admin.unsafe(
								"UPDATE strata_outbox_event SET name='orders.corrected' WHERE id='corrected-event'",
							);
							corrected = true;
						}

						return undefined;
					};
					expect(await worker.processNext()).toBe(true);
					expect(corrected).toBe(true);
					expect(handled).toBe(0);
					expect((await fixture.delivery())[0]).toMatchObject({
						status: 'failed',
						attempts: 1,
						error_code: 'listener_unregistered',
					});
					expect(await worker.processNext()).toBe(false);
				},
				{ connection: isolatedConnection(database) },
			);
		} finally {
			await admin.close();
		}
	}, 'outbox_correction'));

test('a worker rejects a valid JSON payload above its own UTF-8 byte limit', async () => {
	let handled = 0;

	const receipt = listener('receipt', async () => {
		handled++;
	});

	const payload = 'é'.repeat(12);

	expect(JSON.stringify(payload).length).toBeLessThanOrEqual(16);
	expect(new TextEncoder().encode(JSON.stringify(payload)).byteLength).toBeGreaterThan(16);
	await withOutboxes(
		[
			{ maxPayloadBytes: 128, listeners: [receipt] },
			{ maxPayloadBytes: 16, listeners: [receipt] },
		],
		async (fixture) => {
			const [publisher, worker] = fixture.outboxes;

			if (!publisher || !worker) {
				throw new Error('Missing coordinators');
			}

			await fixture.publish(publisher, 'worker-payload-bound', payload);
			expect(await worker.processNext()).toBe(true);
			expect((await fixture.delivery())[0]).toMatchObject({
				status: 'failed',
				attempts: 1,
				error_code: 'invalid_payload',
			});
			expect(await worker.processNext()).toBe(false);
			expect(handled).toBe(0);
		},
	);
});

test('a resolver result with non-cloneable tenant metadata fails permanently before listener admission', async () => {
	let handled = 0;

	let metadataCalls = 0;

	const receipt = listener('receipt', async () => {
		handled++;
	});

	await withOutboxes(
		[
			{
				resolveTenant: async () => ({
					id: 42,
					slug: 'non-cloneable',
					metadata: {
						callback: () => {
							metadataCalls++;
						},
					},
				}),
				listeners: [receipt],
			},
		],
		async (fixture) => {
			const worker = fixture.outboxes[0];

			if (!worker) {
				throw new Error('Missing worker');
			}

			await fixture.publish(worker, 'non-cloneable-tenant', {}, 42);
			expect(await worker.processNext()).toBe(true);
			expect((await fixture.delivery())[0]).toMatchObject({
				status: 'failed',
				attempts: 1,
				error_code: 'tenant_unresolved',
			});
			expect(await worker.processNext()).toBe(false);
			expect(handled).toBe(0);
			expect(metadataCalls).toBe(0);
		},
	);
});
