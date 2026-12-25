import { describe, expect, jest, spyOn, test } from 'bun:test';

import { createPersistenceInvocation } from '@getstrata/bootstrap/persistenceInvocation';
import type { ApplicationConfig } from '@getstrata/core/contracts/application';
import type { PersistenceInvocation } from '@getstrata/core/contracts/persistence';
import { PersistenceError } from '@getstrata/core/database/errors';
import type { TransactionSession } from '@getstrata/core/database/session';
import {
	createSqlOutboxBindings,
	type DurableListener,
	SqlOutbox,
} from '@getstrata/core/events/outbox';
import { Logger, runWithLogger } from '@getstrata/core/logging/logger';
import { listen, SQL } from 'bun';

import { createOutboxMigration } from '../../src/core/events/outbox/migration';
import { databaseUnavailable } from '../../src/core/events/outbox/support';
import { ownerBrand } from '../../src/core/events/outbox/types';
import { workerApplicationShutdown } from '../../src/core/events/outbox/workerTransport';
import { currentTenant } from '../../src/core/tenant/tenantContext';
import { bounded, deferred, pending } from '../fixtures/applicationOwnershipSupport';
import { isolatedConnection, withIsolatedPostgres } from '../helpers/isolatedPostgres';
import {
	createNativePersistenceApplication,
	sessionSql,
} from '../helpers/nativePersistenceApplication';
import { type OutboxFixture, withOutboxes } from '../helpers/outboxApplication';

const tenant = { id: 42, slug: 'outbox', plan: 'free' as const, region: 'eu' as const };

const listener = (handle: DurableListener['handle'], name = 'receipt'): DurableListener => ({
	name,
	event: 'orders.created',
	handle,
});

async function expectNativeFailure(promise: Promise<unknown>, message: string) {
	const failure: unknown = await promise.catch((error: unknown) => error);

	expect(failure).toBeInstanceOf(PersistenceError);
	let native = failure;

	while (native instanceof PersistenceError) {
		native = native.cause;
	}

	expect(native).toBeInstanceOf(Error);
	expect((native as Error).message).toContain(message);
}

function occurrences(error: unknown): unknown[] {
	return error instanceof AggregateError ? error.errors.flatMap(occurrences) : [error];
}

async function expectCancellation(promise: Promise<unknown>, signal: AbortSignal) {
	const rejected = await promise.then(
		() => {
			throw new Error('Expected cancellation rejection');
		},
		(error) => error,
	);

	const failures = occurrences(rejected);

	expect(failures.length).toBeGreaterThan(0);
	expect(failures.every((error) => error === signal.reason)).toBe(true);
}

/**
 * Corrupt-row fixture: drops the official CHECK constraints and widens the counters so rows the
 * migration forbids (and a 64-bit or text counter) can be stored to prove the reader's boundary.
 */
async function loosenDeliveryCounters(db: OutboxFixture['db'], type: 'BIGINT' | 'TEXT') {
	await db.unsafe(
		`ALTER TABLE strata_outbox_delivery
			DROP CONSTRAINT strata_outbox_delivery_status_check,
			DROP CONSTRAINT strata_outbox_delivery_attempts_check,
			DROP CONSTRAINT strata_outbox_delivery_max_attempts_check,
			ALTER COLUMN attempts DROP DEFAULT,
			ALTER COLUMN attempts TYPE ${type},
			ALTER COLUMN max_attempts TYPE ${type}`,
	);
}

/** A real Bun SQL connection-refused failure, from a loopback port that no longer listens. */
async function refusedSqlError(): Promise<unknown> {
	const peer = listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } });

	const port = peer.port;

	peer.stop(true);
	const sql = new SQL({
		url: `postgres://synthetic:synthetic-db-password@127.0.0.1:${port}/db`,
		connectionTimeout: 2,
	});

	try {
		return await sql`SELECT 1`.then(
			() => {
				throw new Error('Expected a refused connection');
			},
			(error: unknown) => error,
		);
	} finally {
		await sql.close({ timeout: 0 });
	}
}

/** The outbox worker's own pause timers (not leases or transport timers), by their delay. */
/** The server's reply to a wrong password (SQLSTATE 28P01), from the fixture's own server. */
async function rejectedLoginError(): Promise<unknown> {
	const url = new URL(process.env.DATABASE_URL ?? '');

	url.password = 'synthetic-db-password';
	const sql = new SQL({ url: url.toString(), connectionTimeout: 2 });

	try {
		return await sql`SELECT 1`.then(
			() => {
				throw new Error('Expected a rejected login');
			},
			(error: unknown) => error,
		);
	} finally {
		await sql.close({ timeout: 0 });
	}
}

function pauseDelays(timers: ReturnType<typeof spyOn<typeof globalThis, 'setTimeout'>>) {
	return timers.mock.calls
		.filter(([callback]) => typeof callback === 'function' && callback.name === 'done')
		.map(([, delay]) => delay);
}

describe('durable SQL outbox', () => {
	test('outbox rejects a nonarray listener catalog before opening storage', () => {
		expect(() =>
			createSqlOutboxBindings({
				connection: 'main',
				tenancy: 'none',
				invoke: async () => {
					throw new Error('Malformed bindings must not invoke storage');
				},
				listeners: {} as never,
			}),
		).toThrow('Durable listeners must be an array.');
	});

	test('invalid clock and orphaned delivery observations fail before advancing a lease', async () => {
		await withOutboxes(
			[
				{
					listeners: [
						listener(() => {
							throw new Error('Malformed input must not reach a listener');
						}),
					],
				},
			],
			async (fixture) => {
				const [outbox] = fixture.outboxes;

				if (!outbox) {
					throw new Error('Missing fixture outbox');
				}

				await fixture.publish(outbox);
				const original = await fixture.delivery();

				for (const [query, rows, expected] of [
					['AS now_ms', [{ now_ms: NaN }], 'Database did not return a valid outbox clock.'],
					['SELECT * FROM strata_outbox_event', [], 'Outbox event missing for delivery.'],
				] as const) {
					fixture.faults.afterExecute = (policy, { text }, actual) =>
						policy === 'outbox.claim' && text.includes(query) ? rows : actual;
					await expect(outbox.processNext()).rejects.toThrow(expected);
					expect(await fixture.delivery()).toEqual(original);
				}
			},
		);
	});

	test('a conditional claim that never acquired its lease never invokes a listener', async () => {
		let deliveries = 0;

		await withOutboxes(
			[
				{
					listeners: [
						listener(async () => {
							deliveries++;
						}),
					],
				},
			],
			async (fixture) => {
				const [outbox] = fixture.outboxes;

				if (!outbox) {
					throw new Error('Missing fixture outbox');
				}

				await fixture.publish(outbox);
				// Returning NULL from a row trigger silently skips the update, like RAISE(IGNORE).
				await fixture.db.unsafe(
					'CREATE FUNCTION reject_fixture_claim() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NULL; END $$',
				);
				await fixture.db.unsafe(`CREATE TRIGGER reject_fixture_claim
				BEFORE UPDATE OF lease_token ON strata_outbox_delivery
				FOR EACH ROW WHEN (NEW.status = 'processing') EXECUTE FUNCTION reject_fixture_claim()`);
				const pending = await fixture.delivery();

				expect(await outbox.processNext()).toBe(false);
				expect(await fixture.delivery()).toEqual(pending);
				expect(deliveries).toBe(0);
			},
		);
	});

	test('shutdown after finding a delivery and its event leaves the pending row unchanged', async () => {
		let deliveries = 0;

		await withOutboxes(
			[
				{
					listeners: [
						listener(async () => {
							deliveries++;
						}),
					],
				},
			],
			async (fixture) => {
				const [outbox] = fixture.outboxes;

				if (!outbox) {
					throw new Error('Missing fixture outbox');
				}

				await fixture.publish(outbox);
				const before = await fixture.delivery();

				const shutdown = new AbortController();

				const reason = new Error('Application admission closed after event read');

				fixture.faults.afterExecute = (policy, { text }, rows) => {
					if (policy === 'outbox.claim' && text.startsWith('SELECT * FROM strata_outbox_event')) {
						shutdown.abort(reason);
					}

					return rows;
				};
				const workerOptions = {
					signal: new AbortController().signal,
					[workerApplicationShutdown]: shutdown.signal,
				};

				await expect(outbox.work(workerOptions)).rejects.toBe(reason);
				expect(shutdown.signal.aborted).toBe(true);
				expect(await fixture.delivery()).toEqual(before);
				expect(deliveries).toBe(0);
			},
		);
	});

	test('a caller cancelling during the claim cannot invoke a claimed listener', async () => {
		let deliveries = 0;

		const cancellation = new AbortController();

		await withOutboxes(
			[
				{
					listeners: [
						listener(async () => {
							deliveries++;
						}),
					],
				},
			],
			async (fixture) => {
				const [outbox] = fixture.outboxes;

				if (!outbox) {
					throw new Error('Missing fixture outbox');
				}

				await fixture.publish(outbox);
				fixture.faults.afterExecute = (policy, { text }, rows) => {
					if (policy === 'outbox.claim' && text.startsWith('SELECT lease_token')) {
						cancellation.abort(new Error('Cancellation observed as the claim settles'));
					}

					return rows;
				};
				await expectCancellation(
					outbox.processNext({ signal: cancellation.signal }),
					cancellation.signal,
				);
				expect(cancellation.signal.aborted).toBe(true);
				expect(deliveries).toBe(0);
				expect((await fixture.delivery())[0]?.status).not.toBe('completed');
			},
		);
	});

	test('late cancellation suppresses success publication for a completed listener', async () => {
		let deliveries = 0;

		const cancellation = new AbortController();

		await withOutboxes(
			[
				{
					listeners: [
						listener(async () => {
							deliveries++;
						}),
					],
				},
			],
			async (fixture) => {
				const [outbox] = fixture.outboxes;

				if (!outbox) {
					throw new Error('Missing fixture outbox');
				}

				await fixture.publish(outbox);
				fixture.faults.beforeInvoke = (envelope) => {
					if (envelope.actor?.kind === 'system' && envelope.actor.policy === 'outbox.finish') {
						cancellation.abort(new Error('Cancellation before success bookkeeping'));
					}
				};
				await expectCancellation(
					outbox.processNext({ signal: cancellation.signal }),
					cancellation.signal,
				);
				expect(cancellation.signal.aborted).toBe(true);
				expect(deliveries).toBe(1);
				expect((await fixture.delivery())[0]?.status).toBe('processing');
			},
		);
	});

	test('read-only delivery inspection distinguishes missing, pending, processing and completed', async () => {
		let release!: () => void;

		let entered!: () => void;

		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});

		const admission = new Promise<void>((resolve) => {
			entered = resolve;
		});

		await withOutboxes(
			[
				{
					listeners: [
						listener(async () => {
							entered();
							await gate;
						}),
					],
				},
				{ listeners: [] },
			],
			async (fixture) => {
				const [outbox, retired] = fixture.outboxes;

				if (!outbox || !retired) {
					throw Error('Missing fixture coordinator');
				}

				const { db, publish } = fixture;

				expect(await fixture.inspect(outbox, 'missing', 'receipt')).toBeNull();
				await publish(outbox);
				const before = await db.unsafe('SELECT * FROM strata_outbox_delivery');

				expect(await fixture.inspect(outbox, 'order:1', 'receipt')).toEqual({
					status: 'pending',
					attempts: 0,
					maxAttempts: 5,
				});
				expect(await fixture.inspect(outbox, 'order:1', 'unknown')).toBeNull();
				expect(await db.unsafe('SELECT * FROM strata_outbox_delivery')).toEqual(before);
				const processing = outbox.processNext();

				try {
					await admission;
					expect(await fixture.inspect(outbox, 'order:1', 'receipt')).toEqual({
						status: 'processing',
						attempts: 1,
						maxAttempts: 5,
					});
				} finally {
					release();
					await processing;
				}

				expect(await fixture.inspect(retired, 'order:1', 'receipt')).toEqual({
					status: 'completed',
					attempts: 1,
					maxAttempts: 5,
				});
			},
		);
	});
	test('inspection observes terminal failure and replay without implementing replay itself', async () => {
		await withOutboxes(
			[
				{
					maxAttempts: 1,
					listeners: [
						listener(async () => {
							throw new Error('provider-secret');
						}),
					],
				},
			],
			async (fixture) => {
				const [outbox] = fixture.outboxes;

				if (!outbox) {
					throw Error('Missing fixture coordinator');
				}

				const { publish } = fixture;

				await publish(outbox);
				await outbox.processNext();
				expect(await fixture.inspect(outbox, 'order:1', 'receipt')).toEqual({
					status: 'failed',
					attempts: 1,
					maxAttempts: 1,
				});
				await outbox.replay('order:1', 'receipt');
				expect(await fixture.inspect(outbox, 'order:1', 'receipt')).toEqual({
					status: 'pending',
					attempts: 0,
					maxAttempts: 1,
				});
				for (const [event, name] of [
					["bad'", 'receipt'],
					['order:1', "bad'"],
					['', 'receipt'],
					['x'.repeat(65), 'receipt'],
					['order:1', 'x'.repeat(129)],
				] as const) {
					await expect(fixture.inspect(outbox, event, name)).rejects.toThrow('Invalid durable');
				}
			},
		);
	});
	test('inspection rejects corrupt status and unsafe persisted counters', async () => {
		await withOutboxes([{ listeners: [listener(async () => {})] }], async (fixture) => {
			const [outbox] = fixture.outboxes;

			if (!outbox) {
				throw Error('Missing fixture coordinator');
			}

			const { db, publish } = fixture;

			await publish(outbox);
			await loosenDeliveryCounters(db, 'BIGINT');
			for (const [status, attempts, max] of [
				['invalid', 0, 5],
				['pending', -1, 5],
				['pending', 0, 0],
				['pending', 9007199254740992, 5],
				['pending', 0, 9007199254740992],
			]) {
				await db.unsafe(
					'UPDATE strata_outbox_delivery SET status=$1,attempts=$2::bigint,max_attempts=$3::bigint',
					[status, attempts, max],
				);
				await expect(fixture.inspect(outbox, 'order:1', 'receipt')).rejects.toThrow(
					'Invalid outbox delivery snapshot',
				);
			}
		});
	});

	test('publication commits no side effects; restart delivers the persisted listener snapshot', async () => {
		const received: unknown[] = [];

		await withOutboxes(
			[
				{
					listeners: [
						listener(async (event) => {
							received.push(event);
						}),
					],
				},
				{
					listeners: [
						listener(async (event) => {
							received.push(event);
						}),
					],
				},
			],
			async (fixture) => {
				const [original, restarted] = fixture.outboxes;

				if (!original || !restarted) {
					throw Error('Missing fixture coordinator');
				}

				const { publish, delivery } = fixture;

				await publish(original);
				expect(received).toEqual([]);

				expect(await restarted.processNext()).toBe(true);
				expect(received).toEqual([
					{
						id: 'order:1',
						name: 'orders.created',
						version: 1,
						tenantId: null,
						payload: { amount: 100 },
					},
				]);
				expect((await delivery())[0]?.status).toBe('completed');
				expect(await restarted.processNext()).toBe(false);
				await fixture.migration('down');
			},
		);
	});
	test('rollback and savepoint discard events together with business writes', async () => {
		await withOutboxes([{ listeners: [listener(async () => {})] }], async (fixture) => {
			const [outbox] = fixture.outboxes;

			if (!outbox) {
				throw Error('Missing fixture coordinator');
			}

			const { delivery } = fixture;

			await expect(
				fixture.transaction(async (selected) => {
					await outbox.publish(selected, 'orders.created', 1, { tenantId: null });
					throw new Error('rollback');
				}),
			).rejects.toThrow('rollback');
			expect(await delivery()).toEqual([]);
			await fixture.transaction(async (selected) => {
				await expect(
					selected.transaction(async (selected) => {
						await outbox.publish(selected, 'orders.created', 2, { tenantId: null });
						throw new Error('nested');
					}),
				).rejects.toThrow('nested');
				await outbox.publish(selected, 'orders.created', 3, { tenantId: null });
				await expect(outbox.processNext()).rejects.toThrow('outside business transactions');
				await expect(outbox.replay('order:1', 'receipt')).rejects.toThrow(
					'outside business transactions',
				);
			});
			expect((await delivery()).length).toBe(1);
			await expect(fixture.migration('down')).rejects.toMatchObject({
				cause: { message: expect.stringContaining('undelivered') },
			});
		});
	});
	test('a foreign application selection cannot access the outbox or block its worker', async () => {
		await withOutboxes([{ listeners: [listener(async () => {})] }], async (first) => {
			const [outbox] = first.outboxes;

			if (!outbox) {
				throw Error('Missing first coordinator');
			}

			await withOutboxes([{ listeners: [listener(async () => {})] }], async (second) => {
				const [foreign] = second.outboxes;

				if (!foreign) {
					throw Error('Missing second coordinator');
				}

				await second.transaction(async (selected) => {
					await expect(
						outbox.publish(selected, 'orders.created', {}, { tenantId: null }),
					).rejects.toThrow('scope');
					await expect(outbox.getDelivery(selected, 'order:1', 'receipt')).rejects.toThrow('scope');
				});
				await first.transaction(async () => {
					expect(await foreign.processNext()).toBe(false);
				});
				expect(await first.delivery()).toEqual([]);
				expect(await second.delivery()).toEqual([]);
			});
		});
	});

	test('a selection from another database pool cannot access the outbox or block its worker', async () => {
		await withIsolatedPostgres(async (otherDatabase) => {
			await withOutboxes(
				[{ listeners: [listener(async () => {})] }],
				async (fixture) => {
					const [outbox] = fixture.outboxes;

					if (!outbox) {
						throw Error('Missing fixture coordinator');
					}

					const other = createPersistenceInvocation(fixture.application, 'other');

					await other({ kind: 'command' }, ({ database }) =>
						database.transaction(async (selected) => {
							await expect(
								outbox.publish(selected, 'orders.created', {}, { tenantId: null }),
							).rejects.toThrow('scope');
							await expect(outbox.getDelivery(selected, 'order:1', 'receipt')).rejects.toThrow(
								'scope',
							);
							expect(await outbox.processNext()).toBe(false);
						}),
					);
					expect(await fixture.delivery()).toEqual([]);
				},
				{ additionalConnections: { other: isolatedConnection(otherDatabase) } },
			);
		}, 'b2_outbox_other');
	});

	test('the outbox rejects expired selections and allows worker calls after the transaction ends', async () => {
		await withOutboxes([{ listeners: [listener(async () => {})] }], async (fixture) => {
			const [outbox] = fixture.outboxes;

			if (!outbox) {
				throw Error('Missing fixture coordinator');
			}

			const gate = deferred();

			let stale!: Promise<boolean>;

			let expired!: TransactionSession;

			await fixture.transaction(async (selected) => {
				expired = selected;
				stale = gate.promise.then(() => outbox.processNext());
				await expect(outbox.processNext()).rejects.toThrow('outside business transactions');
				await expect(outbox.work({ signal: new AbortController().signal })).rejects.toThrow(
					'outside business transactions',
				);
			});
			gate.resolve();
			expect(await bounded(stale)).toBe(false);
			await expect(
				outbox.publish(expired, 'orders.created', {}, { tenantId: null }),
			).rejects.toThrow();
			await expect(outbox.getDelivery(expired, 'order:1', 'receipt')).rejects.toThrow();
			expect(await fixture.delivery()).toEqual([]);
		});
	});

	for (const { renewalFails, expires, late = false } of [
		{ renewalFails: false, expires: false },
		{ renewalFails: true, expires: false },
		{ renewalFails: true, expires: true },
		{ renewalFails: true, expires: false, late: true },
	]) {
		test(`caller cancellation joins handler and renewal, retaining renewal failure=${renewalFails}, expires=${expires}, late=${late}`, async () => {
			const leaseMs = 300;

			const controller = new AbortController();

			const entered = deferred();

			const releaseHandler = deferred();

			const renewing = deferred();

			const releaseRenewal = deferred();

			const renewalError = new Error('renewal failed during cancellation');

			let effects = 0;

			await withOutboxes(
				[
					{
						leaseMs,
						maxAttempts: 1,
						listeners: [
							listener(async (_event, { signal }) => {
								entered.resolve();
								await releaseHandler.promise;
								signal.throwIfAborted();
								effects++;
							}),
						],
					},
				],
				async (fixture) => {
					const [outbox] = fixture.outboxes;

					if (!outbox) {
						throw Error('Missing fixture coordinator');
					}

					fixture.faults.beforeInvoke = async (envelope) => {
						if (envelope.actor?.kind === 'system' && envelope.actor.policy === 'outbox.renew') {
							renewing.resolve();
							await releaseRenewal.promise;

							if (renewalFails) {
								throw renewalError;
							}
						}
					};
					await fixture.publish(outbox);
					const [published] = await fixture.db.unsafe<{ available_at: number | string }>(
						'SELECT available_at FROM strata_outbox_delivery',
					);

					const start = Number(published?.available_at);

					let now = start;

					// Keep the database deadline independent of the heartbeat clock. A late
					// renewal failure must remain observable even after local expiry.
					fixture.faults.afterExecute = (_policy, { text }, rows) =>
						text.includes('AS now_ms')
							? rows.map((row) => Object.assign({}, row, { now_ms: now }))
							: rows;
					jest.useFakeTimers();
					let elapsed = 0;

					const clock = spyOn(performance, 'now').mockImplementation(() => elapsed);

					try {
						const processing = outbox.processNext({ signal: controller.signal });

						const rejected = renewalFails
							? processing.then(
									() => {
										throw new Error('Expected cancellation and renewal rejection');
									},
									(error) => {
										const failures = occurrences(error);

										expect(failures).toContain(controller.signal.reason);
										expect(failures).toContain(renewalError);
									},
								)
							: expectCancellation(processing, controller.signal);

						try {
							await bounded(entered.promise);
							elapsed = leaseMs / 3;
							jest.advanceTimersByTime(elapsed);
							await bounded(renewing.promise);
							controller.abort(new Error('caller stopped delivery'));
							await pending(processing);
							releaseHandler.resolve();
							await pending(processing);
							expect((await fixture.delivery())[0]?.status).toBe('processing');
							now = start + (expires ? leaseMs : leaseMs / 2);

							if (late) {
								elapsed = leaseMs;
								jest.advanceTimersByTime(leaseMs - leaseMs / 3);
							}

							releaseRenewal.resolve();
							await bounded(rejected);
							expect(effects).toBe(0);

							if (expires) {
								expect((await fixture.delivery())[0]?.status).toBe('processing');
								expect(await outbox.processNext()).toBe(true);
								expect((await fixture.delivery())[0]?.error_code).toBe('attempts_exhausted');
							} else {
								expect((await fixture.delivery())[0]?.error_code).toBe('delivery_cancelled');
							}

							expect((await fixture.delivery())[0]?.status).toBe('failed');
						} finally {
							controller.abort();
							releaseHandler.resolve();
							releaseRenewal.resolve();
							await rejected;
						}
					} finally {
						clock.mockRestore();
						jest.useRealTimers();
					}
				},
			);
		});
	}

	test('duplicates preserve the original snapshot and conflicting reuse fails', async () => {
		await withOutboxes(
			[
				{ listeners: [listener(async () => {})] },
				{
					listeners: [listener(async () => {}), listener(async () => {}, 'another')],
				},
			],
			async (fixture) => {
				const [outbox, changed] = fixture.outboxes;

				if (!outbox || !changed) {
					throw Error('Missing fixture coordinator');
				}

				const { publish, delivery } = fixture;

				await publish(outbox);

				await publish(changed);
				expect((await delivery()).length).toBe(1);
				await expect(publish(outbox, 'order:1', { amount: 200 })).rejects.toThrow('Conflicting');
				await expect(
					fixture.transaction((selected) =>
						outbox.publish(
							selected,
							'orders.created',
							{ amount: 100 },
							{ id: 'order:1', version: 2, tenantId: null },
						),
					),
				).rejects.toThrow('Conflicting');
			},
		);
	});
	test('failed listeners retain bounded errors and replay does not repeat completed listeners', async () => {
		let failing = true;

		const calls: string[] = [];

		await withOutboxes(
			[
				{
					maxAttempts: 1,
					listeners: [
						listener(async () => {
							calls.push('receipt');
						}),
						listener(async () => {
							if (failing) {
								throw new Error('provider-secret');
							}

							calls.push('second');
						}, 'second'),
					],
				},
			],
			async (fixture) => {
				const [outbox] = fixture.outboxes;

				if (!outbox) {
					throw Error('Missing fixture coordinator');
				}

				const { publish, delivery } = fixture;

				await publish(outbox);
				const logs: string[] = [];

				const logger = new Logger('outbox', {
					sink: {
						write: (line) => {
							logs.push(line);
						},
					},
				});

				await runWithLogger(logger, async () => {
					await outbox.processNext();
					await outbox.processNext();
				});
				expect(logs.join('')).not.toContain('provider-secret');
				expect(logs.map((line) => JSON.parse(line))).toContainEqual(
					expect.objectContaining({
						message: 'Outbox delivery failed',
						listener: 'second',
						attempt: 1,
						nextDelayMs: null,
						reason: 'listener_failed',
					}),
				);
				expect((await delivery()).map((row) => [row.status, row.error_code])).toEqual([
					['completed', null],
					['failed', 'listener_failed'],
				]);
				failing = false;
				await outbox.replay('order:1', 'receipt');
				await outbox.replay('order:1', 'second');
				await outbox.processNext();
				expect(calls).toEqual(['receipt', 'second']);
			},
		);
	});
	test('retry schedule persists across worker reconstruction', async () => {
		await withOutboxes(
			[
				{
					retryDelayMs: 35,
					listeners: [
						listener(async () => {
							throw new Error('retry');
						}),
					],
				},
				{ listeners: [listener(async () => {})] },
			],
			async (fixture) => {
				const [outbox, restarted] = fixture.outboxes;

				if (!outbox || !restarted) {
					throw Error('Missing fixture coordinator');
				}

				const { publish, delivery, faults, db } = fixture;

				await publish(outbox);
				const deadline = async () => {
					const [row] = await db.unsafe<{ available_at: number | string }>(
						'SELECT available_at FROM strata_outbox_delivery',
					);

					return Number(row?.available_at);
				};

				// Both workers see the same database clock. Exercise the exact retry boundary
				// without depending on the time needed to open a second connection.
				const start = await deadline();

				let now = start;

				faults.afterExecute = (_policy, { text }, rows) =>
					text.includes('AS now_ms')
						? rows.map((row) => Object.assign({}, row, { now_ms: now }))
						: rows;
				expect(await outbox.processNext()).toBe(true);
				expect((await delivery())[0]?.status).toBe('pending');
				expect(await deadline()).toBe(start + 35);

				now = start + 34;
				expect(await restarted.processNext()).toBe(false);
				expect((await delivery())[0]?.attempts).toBe(1);
				now = start + 35;
				expect(await restarted.processNext()).toBe(true);
				expect((await delivery())[0]?.status).toBe('completed');
				expect((await delivery())[0]?.attempts).toBe(2);
			},
		);
	});
	test('abandoned final attempt becomes recoverable failure rather than vanishing', async () => {
		await withOutboxes(
			[{ maxAttempts: 1, listeners: [listener(async () => {})] }],
			async (fixture) => {
				const [outbox] = fixture.outboxes;

				if (!outbox) {
					throw Error('Missing fixture coordinator');
				}

				const { db, publish, delivery } = fixture;

				await publish(outbox);
				await db.unsafe(
					"UPDATE strata_outbox_delivery SET status='processing', attempts=1, lease_until=0, lease_token='dead'",
				);
				expect(await outbox.processNext()).toBe(true);
				expect((await delivery())[0]?.error_code).toBe('attempts_exhausted');
				await outbox.replay('order:1', 'receipt');
				await outbox.processNext();
				expect((await delivery())[0]?.status).toBe('completed');
			},
		);
	});
	for (const expires of [false, true]) {
		const name = expires
			? 'renewal cannot revive a lease that expired while waiting for the row lock'
			: 'renewal keeps a slow listener owned while another worker polls';

		test(name, async () => {
			const leaseMs = 1200;

			const entered = deferred();

			const release = deferred();

			const locked = deferred();

			await withOutboxes(
				[
					{
						leaseMs,
						listeners: [
							listener(async () => {
								entered.resolve();
								await release.promise;
							}),
						],
					},
					{ listeners: [listener(async () => {})] },
				],
				async ({ outboxes, db, faults, publish, delivery }) => {
					const [owner, contender] = outboxes;

					if (!owner || !contender) {
						throw Error('Missing fixture coordinator');
					}

					await publish(owner);
					const [published] = await db.unsafe<{ available_at: number | string }>(
						'SELECT available_at FROM strata_outbox_delivery',
					);

					const start = Number(published?.available_at);

					const deadline = start + leaseMs;

					let now = start;

					// Run the real heartbeat and PostgreSQL writes. Advance only the clock reply
					// to model a lock acquired halfway through the lease or exactly at expiry.
					faults.afterExecute = (policy, { text }, rows) => {
						if (policy === 'outbox.renew') {
							now = Math.max(now, start + leaseMs / 2);

							if (text.includes('FOR UPDATE')) {
								if (expires) {
									now = deadline;
								}

								locked.resolve();
							}
						}

						return text.includes('AS now_ms')
							? rows.map((row) => Object.assign({}, row, { now_ms: now }))
							: rows;
					};
					const running = owner.processNext();

					try {
						await bounded(entered.promise, 'listener admission');
						await bounded(locked.promise, 'outbox heartbeat');
						// This read waits for the renewal transaction to release its row lock.
						const [row] = await db.unsafe<{ lease_until: number | string }>(
							'SELECT lease_until FROM strata_outbox_delivery FOR UPDATE',
						);

						expect(Number(row?.lease_until)).toBe(expires ? deadline : now + leaseMs);
						now = deadline + 1;
						expect(await contender.processNext()).toBe(expires);
					} finally {
						release.resolve();
						await running;
					}
					expect((await delivery())[0]).toMatchObject({
						status: 'completed',
						attempts: expires ? 2 : 1,
					});
				},
			);
		});
	}

	test('lost ownership aborts the old handler and fences its acknowledgement', async () => {
		let entered!: () => void;

		const admission = new Promise<void>((resolve) => {
			entered = resolve;
		});

		await withOutboxes(
			[
				{
					leaseMs: 90,
					listeners: [
						listener(async (_, { signal }) => {
							entered();
							await new Promise<void>((resolve) =>
								signal.addEventListener('abort', () => resolve(), { once: true }),
							);
						}),
					],
				},
			],
			async (fixture) => {
				const [outbox] = fixture.outboxes;

				if (!outbox) {
					throw Error('Missing fixture coordinator');
				}

				const { db, publish, delivery } = fixture;

				await publish(outbox);
				const processing = outbox.processNext();

				await admission;
				await db.unsafe(
					"UPDATE strata_outbox_delivery SET lease_token='new-owner', status='completed', lease_until=NULL",
				);
				await processing;
				expect((await delivery())[0]?.status).toBe('completed');
			},
		);
	});
	test('captured tenant is resolved and missing/incorrect tenants fail closed', async () => {
		const seen: number[] = [];

		await withOutboxes(
			[
				{
					maxAttempts: 1,
					resolveTenant: async () => tenant,
					listeners: [
						listener(async (event) => {
							seen.push(Number(event.tenantId));
						}),
					],
				},
				{
					maxAttempts: 1,
					resolveTenant: async () => null,
					listeners: [
						listener(async () => {
							throw new Error('must not run');
						}),
					],
				},
			],
			async (fixture) => {
				const [outbox, unavailable] = fixture.outboxes;

				if (!outbox || !unavailable) {
					throw Error('Missing fixture coordinator');
				}

				const { publish, delivery } = fixture;

				await publish(outbox, 'order:1', { amount: 100 }, tenant.id);
				await outbox.processNext();
				expect(seen).toEqual([42]);

				await publish(unavailable, 'order:2', { amount: 100 }, tenant.id);
				await unavailable.processNext();
				expect((await delivery())[1]?.status).toBe('failed');
			},
		);
	});
	test('listeners run as a detached tenant snapshot, not the resolver object', async () => {
		const shared = { id: tenant.id, slug: 'shared', metadata: { plan: 'pro' } };

		const seen: unknown[] = [];

		await withOutboxes(
			[
				{
					maxAttempts: 1,
					resolveTenant: async () => shared,
					listeners: [
						listener(async () => {
							// A resolver cache handing the same object to other work mutates it.
							shared.id = 99;
							shared.metadata.plan = 'free';
							const active = currentTenant();

							seen.push(active, Object.isFrozen(active), active === shared);
						}),
					],
				},
			],
			async (fixture) => {
				const [outbox] = fixture.outboxes;

				if (!outbox) {
					throw Error('Missing fixture coordinator');
				}

				await fixture.publish(outbox, 'order:1', { amount: 100 }, tenant.id);
				await outbox.processNext();
				expect(seen).toEqual([
					{ id: tenant.id, slug: 'shared', metadata: { plan: 'pro' } },
					true,
					false,
				]);
			},
		);
	});
	test('removed or incompatible listeners retain their delivery for repair', async () => {
		await withOutboxes(
			[{ maxAttempts: 1, listeners: [listener(async () => {})] }, { listeners: [] }],
			async (fixture) => {
				const [original, removed] = fixture.outboxes;

				if (!original || !removed) {
					throw Error('Missing fixture coordinator');
				}

				const { publish, delivery } = fixture;

				await publish(original);

				expect(await removed.processNext()).toBe(false);
				expect((await delivery())[0]).toMatchObject({ status: 'pending', attempts: 0 });
			},
		);
	});
	test('caller cancellation reaches the handler and never acknowledges success', async () => {
		const controller = new AbortController();

		await withOutboxes(
			[
				{
					maxAttempts: 1,
					listeners: [
						listener(async (_, { signal }) => {
							controller.abort();
							expect(signal.aborted).toBe(true);
						}),
					],
				},
			],
			async (fixture) => {
				const [outbox] = fixture.outboxes;

				if (!outbox) {
					throw Error('Missing fixture coordinator');
				}

				const { publish, delivery } = fixture;

				await publish(outbox);
				await expectCancellation(
					outbox.processNext({ signal: controller.signal }),
					controller.signal,
				);
				expect((await delivery())[0]?.status).toBe('failed');
				await expect(outbox.processNext({ signal: controller.signal })).rejects.toThrow();
				await expectCancellation(outbox.work({ signal: controller.signal }), controller.signal);
			},
		);
	});
	test('worker loop drains and wakes promptly from a long poll on cancellation', async () => {
		const controller = new AbortController();

		await withOutboxes(
			[
				{
					listeners: [
						listener(async () => {
							controller.abort();
						}),
					],
				},
			],
			async (fixture) => {
				const [outbox] = fixture.outboxes;

				if (!outbox) {
					throw Error('Missing fixture coordinator');
				}

				const { publish } = fixture;

				await publish(outbox);
				await expectCancellation(outbox.work({ signal: controller.signal }), controller.signal);
				const idle = new AbortController();

				const running = outbox.work({ signal: idle.signal, pollMs: 10_000 });

				await Bun.sleep(5);
				idle.abort();
				await running;
			},
		);
	});
	test('the worker survives a lost database with bounded backoff and rate-limited warnings', async () => {
		const refused = await refusedSqlError();

		const handled: string[] = [];

		let next = Promise.withResolvers<void>();

		await withOutboxes(
			[
				{
					listeners: [
						listener(async (event) => {
							handled.push(event.id);
							next.resolve();
						}),
					],
				},
			],
			async (fixture) => {
				const [outbox] = fixture.outboxes;

				if (!outbox) {
					throw Error('Missing fixture coordinator');
				}

				const lines: string[] = [];

				const waiters: Array<{ count: number; resolve: () => void }> = [];

				const logger = new Logger('outbox', {
					level: 'info',
					sink: {
						write: (line: string) => {
							lines.push(line);
							for (const waiter of waiters.filter(({ count }) => lines.length >= count)) {
								waiter.resolve();
							}
						},
					},
				});

				const logged = (count: number) => {
					const { promise, resolve } = Promise.withResolvers<void>();

					waiters.push({ count, resolve });

					if (lines.length >= count) {
						resolve();
					}

					return bounded(promise, `${count} worker log lines`);
				};

				const records = () =>
					lines.map((line) => {
						const { level, message, errorName, codes, ...rest } = JSON.parse(line);

						return {
							level,
							message,
							errorName,
							codes,
							total: rest.strata_outbox_worker_database_outages_total,
						};
					});

				let failing = 0;

				let reached = Promise.withResolvers<void>();

				// Polls fail before any SQL, as when the database is down; then one reaches it again.
				fixture.faults.beforeInvoke = (envelope) => {
					if (envelope.actor?.kind !== 'system' || envelope.actor.policy !== 'outbox.process') {
						return;
					}

					if (failing > 0) {
						failing--;
						throw refused;
					}

					reached.resolve();
				};

				const clock = spyOn(performance, 'now');

				const timers = spyOn(globalThis, 'setTimeout');

				const controller = new AbortController();

				failing = 4;
				await fixture.publish(outbox, 'order:1');
				const running = runWithLogger(logger, () =>
					outbox.work({ signal: controller.signal, pollMs: 7 }),
				);

				// A worker loop that ends early fails here with its own error, not a timeout.
				const ended = running.then(() => {
					throw new Error('The worker loop ended during the outage.');
				});

				const until = (promise: Promise<void>, label: string) =>
					bounded(Promise.race([promise, ended]), label);

				try {
					await until(next.promise, 'worker delivers once the database returns');
					expect(handled).toEqual(['order:1']);
					// Each failed poll doubles the wait; the first successful poll ends the outage.
					expect(pauseDelays(timers).slice(0, 4)).toEqual([7, 14, 28, 56]);
					await logged(2);
					expect(records()).toEqual([
						{
							level: 'warn',
							message: 'Outbox database connection lost',
							errorName: 'PostgresError',
							codes: ['ERR_POSTGRES_CONNECTION_REFUSED'],
							total: 1,
						},
						{
							level: 'warn',
							message: 'Outbox database connection recovered',
							errorName: undefined,
							codes: undefined,
							total: 1,
						},
					]);

					// A second outage inside the warning interval is counted but not logged.
					reached = Promise.withResolvers<void>();
					failing = 2;
					await until(reached.promise, 'worker reaches the database after a short flap');
					expect(lines).toHaveLength(2);

					// After the interval, the next outage is reported with the running total.
					const now = performance.now();

					clock.mockImplementation(() => now + 30_000);
					reached = Promise.withResolvers<void>();
					next = Promise.withResolvers<void>();
					failing = 1;
					await until(reached.promise, 'worker reaches the database after a third outage');
					await fixture.publish(outbox, 'order:2');
					await until(next.promise, 'worker keeps delivering after recovery');
					expect(handled).toEqual(['order:1', 'order:2']);
					await logged(4);
					expect(records().slice(2)).toEqual([
						{
							level: 'warn',
							message: 'Outbox database connection lost',
							errorName: 'PostgresError',
							codes: ['ERR_POSTGRES_CONNECTION_REFUSED'],
							total: 3,
						},
						{
							level: 'warn',
							message: 'Outbox database connection recovered',
							errorName: undefined,
							codes: undefined,
							total: 3,
						},
					]);
					expect(lines.join('\n')).not.toContain('synthetic-db-password');
				} finally {
					controller.abort();
					await running.catch(() => {});
					clock.mockRestore();
					timers.mockRestore();
				}
			},
		);
	});

	test('a login the server rejects is waited out like a lost database', async () => {
		// Credentials can be rotated, or a role re-enabled, while the worker runs.
		const rejected = await rejectedLoginError();

		expect(rejected).toMatchObject({ errno: '28P01' });

		let next = Promise.withResolvers<void>();

		await withOutboxes([{ listeners: [listener(async () => next.resolve())] }], async (fixture) => {
			const [outbox] = fixture.outboxes;

			if (!outbox) {
				throw Error('Missing fixture coordinator');
			}

			const lines: string[] = [];

			const recovered = Promise.withResolvers<void>();

			const logger = new Logger('outbox', {
				level: 'info',
				sink: {
					write: (line: string) => {
						lines.push(line);

						if (line.includes('Outbox database connection recovered')) {
							recovered.resolve();
						}
					},
				},
			});

			let failing = 3;

			fixture.faults.beforeInvoke = (envelope) => {
				if (
					failing > 0 &&
					envelope.actor?.kind === 'system' &&
					envelope.actor.policy === 'outbox.process'
				) {
					failing--;
					throw rejected;
				}
			};

			const controller = new AbortController();

			await fixture.publish(outbox, 'order:1');
			const running = runWithLogger(logger, () =>
				outbox.work({ signal: controller.signal, pollMs: 1 }),
			);

			const ended = running.then(() => {
				throw new Error('The worker loop ended on a rejected login.');
			});

			try {
				await bounded(
					Promise.race([next.promise, ended]),
					'worker delivers once the login is accepted again',
				);
				expect(failing).toBe(0);
				await bounded(
					Promise.race([recovered.promise, ended]),
					'worker reports the recovered login',
				);
				expect(lines.map((line) => JSON.parse(line))).toMatchObject([
					{
						message: 'Outbox database connection lost',
						errorName: 'PostgresError',
						codes: ['ERR_POSTGRES_AUTHENTICATION_FAILED'],
					},
					{ message: 'Outbox database connection recovered' },
				]);
				expect(lines.join('\n')).not.toContain('synthetic-db-password');
			} finally {
				controller.abort();
				await running.catch(() => {});
				next = Promise.withResolvers<void>();
			}
		});
	});

	test('a lost database at claim is an outage, and backoff never delays shutdown', async () => {
		const refused = await refusedSqlError();

		await withOutboxes([{ listeners: [listener(async () => {})] }], async (fixture) => {
			const [outbox] = fixture.outboxes;

			if (!outbox) {
				throw Error('Missing fixture coordinator');
			}

			const warned = Promise.withResolvers<string>();

			const ignore = () => {};

			// The claim transaction cannot begin: the retried claim is deferred as a lost database.
			fixture.faults.beforeBegin = (policy) => (policy === 'outbox.claim' ? refused : undefined);
			const controller = new AbortController();

			const running = runWithLogger(
				{ debug: ignore, info: ignore, error: ignore, warn: (message) => warned.resolve(message) },
				() => outbox.work({ signal: controller.signal, pollMs: 60_000 }),
			);

			const ended = running.then(() => 'The worker loop ended during the outage.');

			expect(
				await bounded(Promise.race([warned.promise, ended]), 'worker reports the lost database'),
			).toBe('Outbox database connection lost');
			// The loop is now waiting a 60 s backoff; cancellation ends it at once.
			controller.abort();
			await bounded(running, 'worker stops during its outage backoff');
		});
	});

	test('a failure that is not a lost database still ends the worker loop', async () => {
		await withOutboxes([{ listeners: [listener(async () => {})] }], async (fixture) => {
			const [outbox] = fixture.outboxes;

			if (!outbox) {
				throw Error('Missing fixture coordinator');
			}

			const failure = new Error('not a connection failure');

			fixture.faults.beforeInvoke = (envelope) => {
				if (envelope.actor?.kind === 'system' && envelope.actor.policy === 'outbox.process') {
					throw failure;
				}
			};
			await expect(outbox.work({ signal: new AbortController().signal, pollMs: 1 })).rejects.toBe(
				failure,
			);
		});
	});

	test('only a tree made entirely of lost connections counts as a lost database', async () => {
		const refused = await refusedSqlError();

		const shutdown = Object.assign(new Error('the database system is shutting down'), {
			errno: '57P01',
			code: 'ERR_POSTGRES_SERVER_ERROR',
		});

		const wrapped = new PersistenceError('DATABASE_TRANSACTION_FAILED', { cause: shutdown });

		const nest = (depth: number): unknown =>
			depth === 0 ? refused : new AggregateError([nest(depth - 1)]);

		const hostile = new AggregateError([]);

		// The tree has one entry whose descriptor read throws: reflection fails closed.
		Object.defineProperty(hostile, 'errors', {
			value: new Proxy([refused], {
				getOwnPropertyDescriptor() {
					throw new Error('redacted');
				},
			}),
		});

		expect(databaseUnavailable(refused)).toBe(true);
		expect(databaseUnavailable(new AggregateError([wrapped, shutdown]))).toBe(true);
		expect(databaseUnavailable(nest(4))).toBe(true);
		expect(databaseUnavailable(nest(5))).toBe(false);
		expect(databaseUnavailable(new AggregateError(Array.from({ length: 33 }, () => refused)))).toBe(
			false,
		);
		expect(databaseUnavailable(new AggregateError([refused, new Error('other')]))).toBe(false);
		expect(databaseUnavailable(new AggregateError([]))).toBe(false);
		expect(databaseUnavailable(hostile)).toBe(false);
		expect(
			databaseUnavailable(
				Object.assign(new Error('deadlock'), { errno: '40P01', code: 'ERR_POSTGRES_SERVER_ERROR' }),
			),
		).toBe(false);
		expect(databaseUnavailable(undefined)).toBe(false);
	});
	test('a caught publication failure cannot leave a partial listener snapshot', async () => {
		await withOutboxes(
			[
				{
					listeners: [listener(async () => {}), listener(async () => {}, 'second')],
				},
			],
			async (fixture) => {
				const [outbox] = fixture.outboxes;

				if (!outbox) {
					throw Error('Missing fixture coordinator');
				}

				const { db, delivery } = fixture;

				const connection = db;

				await connection.unsafe('CREATE TABLE business (value INTEGER)');
				await connection.unsafe(
					"CREATE FUNCTION reject_second() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'delivery rejected'; END $$",
				);
				await connection.unsafe(
					"CREATE TRIGGER reject_second BEFORE INSERT ON strata_outbox_delivery FOR EACH ROW WHEN (NEW.listener_name='second') EXECUTE FUNCTION reject_second()",
				);

				await fixture.transaction(async (selected) => {
					await sessionSql(selected).unsafe('INSERT INTO business VALUES (1)');
					await expectNativeFailure(
						outbox.publish(selected, 'orders.created', 1, { tenantId: null }),
						'delivery rejected',
					);
				});
				expect(await db.unsafe('SELECT * FROM business')).toEqual([{ value: 1 }]);
				expect(await db.unsafe('SELECT * FROM strata_outbox_event')).toEqual([]);
				expect(await delivery()).toEqual([]);
			},
		);
	});
	for (const expires of [false, true]) {
		const scenario = expires
			? 'renewal SQL failure at settlement expiry leaves recovery to the next owner'
			: 'renewal SQL failure aborts cooperative effects and preserves the failed delivery';

		test(scenario, async () => {
			const leaseMs = 900;

			const entered = deferred();

			let aborted: unknown;

			await withOutboxes(
				[
					{
						maxAttempts: 1,
						leaseMs,
						listeners: [
							listener(async (_, { signal }) => {
								entered.resolve();
								await new Promise<void>((resolve) =>
									signal.addEventListener('abort', () => resolve(), { once: true }),
								);
								aborted = signal.reason;
								expect(signal.aborted).toBe(true);
							}),
						],
					},
				],
				async (fixture) => {
					const [outbox] = fixture.outboxes;

					if (!outbox) {
						throw Error('Missing fixture coordinator');
					}

					const { db, publish, delivery, faults } = fixture;

					await db.unsafe(
						"CREATE FUNCTION reject_renew() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'renew unavailable'; END $$",
					);
					await db.unsafe(
						"CREATE TRIGGER reject_renew BEFORE UPDATE ON strata_outbox_delivery FOR EACH ROW WHEN (OLD.status='processing' AND NEW.status='processing') EXECUTE FUNCTION reject_renew()",
					);

					await publish(outbox);
					const [published] = await db.unsafe<{ available_at: number | string }>(
						'SELECT available_at FROM strata_outbox_delivery',
					);

					const start = Number(published?.available_at);

					let elapsed = 0;

					// The trigger must reject a live renewal. Move settlement to either side
					// of the database fence independently of the time spent waiting for SQL.
					faults.afterExecute = (policy, { text }, rows) => {
						if (!text.includes('AS now_ms')) {
							return rows;
						}

						const now = policy === 'outbox.finish' ? leaseMs - (expires ? 0 : 1) : elapsed;

						return rows.map((row) => Object.assign({}, row, { now_ms: start + now }));
					};
					jest.useFakeTimers();
					const clock = spyOn(performance, 'now').mockImplementation(() => elapsed);

					try {
						const processing = outbox.processNext();

						await bounded(entered.promise);
						elapsed = leaseMs / 3;
						jest.advanceTimersByTime(elapsed);
						expect(await bounded(processing)).toBe(true);
					} finally {
						clock.mockRestore();
						jest.useRealTimers();
					}

					expect(aborted).toEqual(new Error('Outbox lease renewal failed.'));

					if (expires) {
						expect((await delivery())[0]?.status).toBe('processing');
						elapsed = leaseMs;
						expect(await outbox.processNext()).toBe(true);
					}

					const [row] = await delivery();

					expect(row?.status).toBe('failed');
					expect(row?.attempts).toBe(1);
					expect(row?.error_code).toBe(expires ? 'attempts_exhausted' : 'lease_renewal_failed');
				},
			);
		});
	}

	test('invalid worker options reject the returned promise instead of throwing', async () => {
		await withOutboxes([{ listeners: [listener(async () => {})] }], async (fixture) => {
			const [outbox] = fixture.outboxes;

			if (!outbox) {
				throw Error('Missing fixture coordinator');
			}

			const signal = new AbortController().signal;

			const unreadable = {
				pollMs: 10,
				get signal(): AbortSignal {
					throw new Error('signal is unreadable');
				},
			};

			for (const [options, message] of [
				[{ signal, pollMs: 0 }, 'pollMs must be a positive integer'],
				[{ signal, pollMs: 1.5 }, 'pollMs must be a positive integer'],
				[unreadable, 'signal is unreadable'],
			] as const) {
				let work: Promise<void> | undefined;

				expect(() => {
					work = outbox.work(options);
				}).not.toThrow();
				await expect(work).rejects.toThrow(message);
			}
		});
	});
	test('worker infrastructure failures propagate to the supervisor without deleting events', async () => {
		await withOutboxes([{ listeners: [listener(async () => {})] }], async (fixture) => {
			const [outbox] = fixture.outboxes;

			if (!outbox) {
				throw Error('Missing fixture coordinator');
			}

			const { db, publish } = fixture;

			const connection = db;

			await publish(outbox);
			await connection.unsafe('ALTER TABLE strata_outbox_delivery RENAME TO unavailable_delivery');
			await expectNativeFailure(
				outbox.work({ signal: new AbortController().signal }),
				'relation "strata_outbox_delivery" does not exist',
			);
			expect((await db.unsafe('SELECT * FROM strata_outbox_event')).length).toBe(1);
		});
	});
	test('database abort retries are bounded and never repeat listener effects', async () => {
		let effects = 0;

		await withOutboxes(
			[
				{
					listeners: [
						listener(async () => {
							effects++;
						}),
					],
				},
			],
			async (fixture) => {
				const [outbox] = fixture.outboxes;

				if (!outbox) {
					throw Error('Missing fixture coordinator');
				}

				const { publish } = fixture;

				await publish(outbox);
				let aborted = 0;

				fixture.faults.beforeBegin = (policy) => {
					if (policy === 'outbox.claim' && aborted++ < 2) {
						return Object.assign(new Error('serialization abort'), {
							errno: '40001',
							code: 'ERR_POSTGRES_SERVER_ERROR',
						});
					}

					return undefined;
				};
				await outbox.processNext();
				expect(effects).toBe(1);
				let attempts = 0;

				fixture.faults.beforeBegin = (policy) => {
					if (policy !== 'outbox.claim') {
						return undefined;
					}

					attempts++;

					return Object.assign(new Error('deadlock'), {
						errno: '40P01',
						code: 'ERR_POSTGRES_SERVER_ERROR',
					});
				};
				await expectNativeFailure(outbox.processNext(), 'deadlock');
				expect(attempts).toBe(5);
			},
		);
	});

	test('cancelling during finish backoff retains the lease without a second finish attempt', async () => {
		let effects = 0;

		await withOutboxes(
			[
				{
					listeners: [
						listener(async () => {
							effects++;
						}),
					],
				},
			],
			async ({ faults, outboxes, publish, delivery }) => {
				const [outbox] = outboxes;

				if (!outbox) {
					throw new Error('Missing fixture coordinator');
				}

				await publish(outbox);
				const stop = new AbortController();

				const reason = new Error('Finish cancelled while waiting to retry');

				let attempts = 0;

				faults.beforeBegin = (policy) => {
					if (policy !== 'outbox.finish') {
						return undefined;
					}

					attempts++;

					return Object.assign(new Error('Finish transaction serialization abort'), {
						code: 'ERR_POSTGRES_SERVER_ERROR',
						errno: '40001',
					});
				};
				const sleep = Bun.sleep.bind(Bun);

				const backoff = spyOn(Bun, 'sleep').mockImplementation(async (duration) => {
					if (attempts === 1 && duration === 10) {
						stop.abort(reason);
					}

					await sleep(duration);
				});

				try {
					await expectNativeFailure(
						outbox.processNext({ signal: stop.signal }),
						'serialization abort',
					);
					expect(stop.signal.reason).toBe(reason);
					expect(attempts).toBe(1);
					expect(effects).toBe(1);
					const deliveries = await delivery();

					expect(deliveries).toHaveLength(1);
					expect(deliveries[0]).toMatchObject({
						status: 'processing',
						attempts: 1,
						lease_token: expect.any(String),
					});
				} finally {
					backoff.mockRestore();
				}
			},
		);
	});

	test('non-error coordination failures propagate once without executing listeners', async () => {
		let effects = 0;

		let attempts = 0;

		const failure = 'unclassified transport failure';

		await withOutboxes(
			[
				{
					listeners: [
						listener(async () => {
							effects++;
						}),
					],
				},
			],
			async (fixture) => {
				const [outbox] = fixture.outboxes;

				if (!outbox) {
					throw Error('Missing fixture coordinator');
				}

				const before = { ...fixture.faults.disposal };

				fixture.faults.unknownBegin = (policy) => {
					if (policy !== 'outbox.claim') {
						return undefined;
					}

					attempts++;

					return failure;
				};
				const rejected = await outbox.processNext().catch((error: unknown) => error);

				const unknown = occurrences(rejected).filter(
					(error) =>
						error instanceof PersistenceError &&
						error.code === 'DATABASE_TRANSACTION_UNKNOWN' &&
						error.data === 'unknown' &&
						occurrences(error.cause).includes(failure),
				);

				expect(unknown.length).toBeGreaterThan(0);
				expect(fixture.faults.disposal.discards - before.discards).toBe(1);
				expect(fixture.faults.disposal.releases - before.releases).toBe(0);
				expect(attempts).toBe(1);
				expect(effects).toBe(0);
			},
		);
	});

	for (const stalledRoot of [2, 3]) {
		test(
			stalledRoot === 2
				? 'stalled lease renewal expires cooperatively and work remains recoverable'
				: 'a stalled renewal after a successful heartbeat still expires and remains recoverable',
			async () => {
				await withOutboxes(
					[
						{
							leaseMs: 90,
							maxAttempts: 1,
							listeners: [
								listener(async (_, { signal }) => {
									await new Promise<void>((resolve) =>
										signal.addEventListener('abort', () => resolve(), { once: true }),
									);
									expect(signal.reason.message).toBe('Outbox lease expired.');
								}),
							],
						},
					],
					async (fixture) => {
						const [outbox] = fixture.outboxes;

						if (!outbox) {
							throw Error('Missing fixture coordinator');
						}

						const { publish, delivery } = fixture;

						await publish(outbox);
						let renewals = 0;

						fixture.faults.beforeInvoke = async (envelope) => {
							if (
								envelope.actor?.kind === 'system' &&
								envelope.actor.policy === 'outbox.renew' &&
								++renewals === stalledRoot - 1
							) {
								await Bun.sleep(130);
							}
						};
						await outbox.processNext();
						expect((await delivery())[0]?.status).toBe('processing');
						await outbox.processNext();
						expect((await delivery())[0]?.error_code).toBe('attempts_exhausted');
					},
				);
			},
		);
	}

	test('validates the contract before writes', async () => {
		await withOutboxes(
			[{ listeners: [listener(async () => {})], maxPayloadBytes: 10 }],
			async (fixture) => {
				const [outbox] = fixture.outboxes;

				if (!outbox) {
					throw Error('Missing fixture coordinator');
				}

				const { publish } = fixture;

				await expect(
					fixture.run((database) =>
						outbox.publish(database as never, 'orders.created', 1, { tenantId: null }),
					),
				).rejects.toThrow('transaction');
				await expect(publish(outbox, 'bad id')).rejects.toThrow('identifier');
				await expect(publish(outbox, 'valid', undefined)).rejects.toThrow('oversized');
				await expect(
					fixture.transaction((selected) =>
						outbox.publish(selected, 'orders.created', undefined, { tenantId: null }),
					),
				).rejects.toThrow('payload');
				await expect(
					fixture.transaction((selected) =>
						outbox.publish(selected, 'missing', 1, { tenantId: null }),
					),
				).rejects.toThrow('No durable');
				await expect(
					fixture.transaction((selected) =>
						outbox.publish(selected, 'orders.created', 1, { version: 0, tenantId: null }),
					),
				).rejects.toThrow('positive integer');
				expect(() =>
					createSqlOutboxBindings({
						invoke: fixture.invoke,
						connection: 'main',
						tenancy: 'none',
						leaseMs: 10,
						listeners: [],
					}),
				).toThrow('at least 30');
				expect(() =>
					createSqlOutboxBindings({
						invoke: fixture.invoke,
						connection: 'main',
						tenancy: 'none',
						maxAttempts: 0,
						listeners: [],
					}),
				).toThrow('positive integer');
				expect(() =>
					createSqlOutboxBindings({
						invoke: fixture.invoke,
						connection: 'main',
						tenancy: 'none',
						listeners: [listener(async () => {}), listener(async () => {})],
					}),
				).toThrow('unique');
			},
		);
	});
});

test('public outbox declarations refuse incomplete owners and inert malformed listener metadata', () => {
	let effects = 0;

	const invoke = async () => {
		effects++;
		throw new Error('Invalid declarations must never invoke application work');
	};

	const options = { invoke, connection: 'main', tenancy: 'none' as const, listeners: [] };

	for (const invalid of [
		undefined,
		null,
		{},
		{ ...options, invoke: undefined },
		{ ...options, invoke: {} },
		{ ...options, connection: undefined },
		{ ...options, connection: ' ' },
		{ ...options, tenancy: undefined },
		{ ...options, tenancy: 'unsupported' },
	]) {
		expect(() => createSqlOutboxBindings(invalid as never)).toThrow(
			'Explicit outbox owner, connection and tenancy are required.',
		);
	}

	const accessor = (key: string, initial: object = {}) =>
		Object.defineProperty(initial, key, {
			enumerable: true,
			get() {
				effects++;
				throw new Error('Listener getter must remain inert');
			},
		});

	const inheritedName = Object.assign(Object.create({ name: 'inherited' }), {
		event: 'orders.created',
		handle: async () => {
			effects++;
		},
	});

	const inheritedEvent = Object.assign(Object.create({ event: 'orders.created' }), {
		name: 'receipt',
		handle: async () => {
			effects++;
		},
	});

	const handle = async () => {
		effects++;
	};

	const malformed = [
		[null],
		new Array(1),
		accessor('0', [listener(handle)]),
		[accessor('name', { event: 'orders.created', handle })],
		[accessor('event', { name: 'receipt', handle })],
		[inheritedName],
		[inheritedEvent],
		[{ name: 'receipt', event: 'orders.created' }],
		[{ name: 'receipt', event: 'orders.created', handle: 7 }],
		[accessor('handle', { name: 'receipt', event: 'orders.created' })],
	];

	for (const listeners of malformed) {
		expect(() => createSqlOutboxBindings({ ...options, listeners } as never)).toThrow();
	}

	const coercible = {
		get length() {
			effects++;

			return 7;
		},
		toString() {
			effects++;

			return 'receipt';
		},
	};

	for (const field of ['name', 'event'] as const) {
		for (const value of [7, true, ['receipt'], coercible]) {
			expect(() =>
				createSqlOutboxBindings({
					...options,
					listeners: [{ name: 'receipt', event: 'orders.created', handle, [field]: value }],
				} as never),
			).toThrow('Invalid durable event/listener identifier.');
		}
	}

	expect(effects).toBe(0);
	const branded = {};

	Object.defineProperty(branded, ownerBrand, { value: branded });
	Object.freeze(branded);
	expect(() => new SqlOutbox({ owner: branded, tenancy: 'rls', listeners: [] } as never)).toThrow(
		'RLS outbox requires a distinct operations connection.',
	);
	for (const owner of [undefined, null, {}, Object.freeze({})]) {
		expect(() => new SqlOutbox({ owner, tenancy: 'none', listeners: [] } as never)).toThrow(
			'Outbox requires its original graph-owned identity.',
		);
	}

	expect(effects).toBe(0);
});

test('factory listener snapshot preserves own metadata and inherited class handle receiver on actual delivery', async () => {
	class ReceiptHandler {
		#value = 'original-private-receiver';
		async handle(
			_event: Parameters<DurableListener['handle']>[0],
			context: Parameters<DurableListener['handle']>[1],
		) {
			await context.database.execute({
				text: 'INSERT INTO class_receipts VALUES ($1)',
				params: [this.#value],
			});
		}
	}

	class Receipt extends ReceiptHandler {
		name = 'receipt';
		event = 'orders.created';
	}

	const receipt = new Receipt();

	await withOutboxes([{ listeners: [receipt] }], async (fixture) => {
		const outbox = fixture.outboxes[0];

		if (!outbox) {
			throw new Error('Missing genuine coordinator');
		}

		await fixture.db.unsafe('CREATE TABLE class_receipts (value TEXT)');
		receipt.name = 'mutated';
		receipt.event = 'mutated';
		expect(outbox.hasListener('receipt', 'orders.created')).toBe(true);
		expect(outbox.hasListener('mutated')).toBe(false);
		await fixture.publish(outbox);
		expect(await outbox.processNext()).toBe(true);
		expect(await fixture.db.unsafe('SELECT value FROM class_receipts')).toEqual([
			{ value: 'original-private-receiver' },
		]);
		expect(await fixture.inspect(outbox, 'order:1', 'receipt')).toEqual({
			status: 'completed',
			attempts: 1,
			maxAttempts: 5,
		});
	});
});

test('public selected publication rejects malformed immutable origin and option fields before publication SQL', async () => {
	await withIsolatedPostgres(async (database) => {
		let canonical: PersistenceInvocation;

		const binding = createSqlOutboxBindings({
			invoke: (input, work) => canonical(input, work),
			connection: 'main',
			tenancy: 'none',
			listeners: [listener(async () => {})],
		});

		let statements = 0;

		const owner = await createNativePersistenceApplication(
			{
				default: 'main',
				preparation: [binding.token],
				connections: { main: isolatedConnection(database) },
			},
			() => {
				statements++;
			},
			binding.services,
		);

		canonical = createPersistenceInvocation(owner.application, 'main');
		try {
			const outbox = await owner.application.run((scope) => scope.resolve(binding.token));

			await owner.run((db) => createOutboxMigration('boundary').up(sessionSql(db)));
			const origins: readonly ApplicationConfig[] = [
				{},
				{ id: '42' },
				{ id: null },
				{ id: 0 },
				{ id: -1 },
			];

			for (const origin of origins) {
				const before = statements;

				// Malformed tenants never reach the outbox: admission rejects the envelope.
				await expect(
					canonical({ kind: 'command', tenant: origin as never }, () => {
						throw new Error('must not run');
					}),
				).rejects.toThrow(/Execution tenant requires a positive integer id|Unknown execution data/);
				expect(statements).toBe(before);
			}

			let getterEffects = 0;

			const accessor = Object.defineProperty({}, 'tenantId', {
				get() {
					getterEffects++;

					return 42;
				},
			});

			await canonical({ kind: 'command', tenant: { id: 42 } }, (ports) =>
				ports.database.transaction(async (selected) => {
					for (const options of [Object.create({ tenantId: 42 }), accessor]) {
						const before = statements;

						await expect(
							outbox.publish(selected, 'orders.created', {}, options as never),
						).rejects.toThrow('Outbox metadata requires own data fields.');
						expect(statements).toBe(before);
					}

					await expect(
						outbox.publish(selected, 'orders.created', {}, null as never),
					).rejects.toThrow('Invalid outbox declaration.');
					expect(getterEffects).toBe(0);
					const before = statements;

					await expect(
						outbox.publish(selected, 'orders.created', {}, { tenantId: 43 }),
					).rejects.toThrow('Outbox publication tenant must match its immutable execution.');
					expect(statements).toBe(before);
					const coercible = {
						get length() {
							getterEffects++;

							return 7;
						},
						toString() {
							getterEffects++;

							return 'valid-origin';
						},
					};

					for (const value of [7, coercible]) {
						await expect(outbox.getDelivery(selected, value as never, 'receipt')).rejects.toThrow(
							'Invalid durable event/listener identifier.',
						);
						await expect(
							outbox.getDelivery(selected, 'valid-origin', value as never),
						).rejects.toThrow('Invalid durable event/listener identifier.');
						await expect(
							outbox.publish(selected, value as never, {}, { tenantId: 42 }),
						).rejects.toThrow('Invalid durable event/listener identifier.');
						await expect(
							outbox.publish(selected, 'orders.created', {}, { tenantId: 42, id: value as never }),
						).rejects.toThrow('Invalid durable event/listener identifier.');
						expect(statements).toBe(before);
						expect(getterEffects).toBe(0);
					}

					await outbox.publish(
						selected,
						'orders.created',
						{ accepted: true },
						{ id: 'valid-origin' },
					);
				}),
			);
			await owner.run(async (db) => {
				expect(
					await db.execute({
						text: 'SELECT id,tenant_id::int AS tenant_id FROM strata_outbox_event',
						params: [],
					}),
				).toEqual([{ id: 'valid-origin', tenant_id: 42 }]);
			});
		} finally {
			await owner.close();
		}
	}, 'b2_sqlobx');
});

test('delivery reader refuses malformed stored snapshots from actual selected reads', async () => {
	await withOutboxes([{ listeners: [listener(async () => {})] }], async (fixture) => {
		const outbox = fixture.outboxes[0];

		if (!outbox) {
			throw new Error('Missing genuine coordinator');
		}

		await fixture.publish(outbox);
		// Text counters can hold the nonintegral/nonnumeric values that the official integer
		// columns and positivity CHECKs reject. These are explicit corrupt-row fixtures.
		await loosenDeliveryCounters(fixture.db, 'TEXT');
		for (const [attempts, maxAttempts] of [
			['0.5', '5'],
			['invalid', '5'],
			['0', '1.5'],
			['0', 'invalid'],
		]) {
			await fixture.db.unsafe('UPDATE strata_outbox_delivery SET attempts=$1,max_attempts=$2', [
				attempts,
				maxAttempts,
			]);
			await expect(fixture.inspect(outbox, 'order:1', 'receipt')).rejects.toThrow(
				'Invalid outbox delivery snapshot.',
			);
		}

		await fixture.db.unsafe("UPDATE strata_outbox_delivery SET attempts='0',max_attempts='5'");
		expect(await fixture.inspect(outbox, 'order:1', 'receipt')).toEqual({
			status: 'pending',
			attempts: 0,
			maxAttempts: 5,
		});
	});
	await withOutboxes(
		[{ listeners: [] }],
		async (fixture) => {
			const outbox = fixture.outboxes[0];

			if (!outbox) {
				throw new Error('Missing genuine coordinator');
			}

			// A hand-made table: the official migration rejects an invalid status.
			// This proves the public reader boundary, not production-schema write behavior.
			await fixture.db.unsafe(
				'CREATE TABLE strata_outbox_delivery (event_id TEXT,listener_name TEXT,status TEXT,attempts INTEGER,max_attempts INTEGER)',
			);
			await fixture.db.unsafe(
				"INSERT INTO strata_outbox_delivery VALUES ('corrupt','receipt','unrecognized',0,5)",
			);
			await expect(fixture.inspect(outbox, 'corrupt', 'receipt')).rejects.toThrow(
				'Invalid outbox delivery snapshot.',
			);
			expect(await fixture.inspect(outbox, 'absent', 'receipt')).toBeNull();
		},
		{ migrate: false },
	);
});

test('outbox binding captures each public option once and uses only the validated snapshot for real delivery', async () => {
	await withIsolatedPostgres(async (database) => {
		let canonical: PersistenceInvocation;

		const reads = { invoke: 0, connection: 0, tenancy: 0, listeners: 0 };

		let effects = 0;

		const listeners = [
			listener(async () => {
				effects++;
			}),
		];

		const options = {
			get invoke() {
				reads.invoke++;

				return reads.invoke === 1
					? (((input, work) => canonical(input, work)) as PersistenceInvocation)
					: null;
			},
			get connection() {
				reads.connection++;

				return reads.connection === 1 ? 'main' : 'missing';
			},
			get tenancy() {
				reads.tenancy++;

				return reads.tenancy === 1 ? 'none' : 'unsupported';
			},
			get listeners() {
				reads.listeners++;

				return reads.listeners === 1 ? listeners : [];
			},
		};

		const binding = createSqlOutboxBindings(options as never);

		expect(reads).toEqual({ invoke: 1, connection: 1, tenancy: 1, listeners: 1 });
		const owner = await createNativePersistenceApplication(
			{
				default: 'main',
				preparation: [binding.token],
				connections: { main: isolatedConnection(database) },
			},
			undefined,
			binding.services,
		);

		canonical = createPersistenceInvocation(owner.application, 'main');
		try {
			const outbox = await owner.application.run((scope) => scope.resolve(binding.token));

			await owner.run((db) => createOutboxMigration('captured').up(sessionSql(db)));
			await canonical({ kind: 'command' }, (ports) =>
				ports.database.transaction((selected) =>
					outbox.publish(selected, 'orders.created', {}, { tenantId: null, id: 'captured' }),
				),
			);
			expect(await outbox.processNext()).toBe(true);
			expect(effects).toBe(1);
			expect(reads).toEqual({ invoke: 1, connection: 1, tenancy: 1, listeners: 1 });
			await owner.run(async (db) => {
				expect(await outbox.getDelivery(db, 'captured', 'receipt')).toEqual({
					status: 'completed',
					attempts: 1,
					maxAttempts: 5,
				});
			});
		} finally {
			await owner.close();
		}
		for (const field of ['invoke', 'connection', 'tenancy'] as const) {
			let count = 0;

			const invalid = {
				invoke: async () => {
					throw new Error('Invalid binding cannot run');
				},
				connection: 'main',
				tenancy: 'none',
				listeners: [],
			};

			Object.defineProperty(invalid, field, {
				enumerable: true,
				get() {
					count++;

					return field === 'invoke' ? null : '';
				},
			});
			expect(() => createSqlOutboxBindings(invalid as never)).toThrow(
				'Explicit outbox owner, connection and tenancy are required.',
			);
			expect(count).toBe(1);
		}
	}, 'b2_sqlobx');
});

test('delegated original invocation protocol faults bound retries and preserve unknown or committed errors without listener effects', async () => {
	await withIsolatedPostgres(async (database) => {
		let canonical: PersistenceInvocation;

		let failure: unknown;

		let attempts = 0;

		let effects = 0;

		let statements = 0;

		const binding = createSqlOutboxBindings({
			connection: 'main',
			tenancy: 'none',
			listeners: [
				listener(async () => {
					effects++;
				}),
			],
			invoke: (input, work) =>
				canonical(input, (ports) => {
					if (input.actor?.kind === 'system' && input.actor.policy === 'outbox.claim') {
						attempts++;

						if (failure !== undefined) {
							throw failure;
						}
					}

					return work(ports);
				}),
		});

		const owner = await createNativePersistenceApplication(
			{
				default: 'main',
				preparation: [binding.token],
				connections: { main: isolatedConnection(database) },
			},
			() => {
				statements++;
			},
			binding.services,
		);

		canonical = createPersistenceInvocation(owner.application, 'main');
		try {
			const outbox = await owner.application.run((scope) => scope.resolve(binding.token));

			await owner.run((db) => createOutboxMigration('retry-protocol').up(sessionSql(db)));
			const retryable = Object.assign(new Error('fixed protocol retry sentinel'), {
				code: 'ERR_POSTGRES_SERVER_ERROR',
				errno: '40001',
			});

			const independent = new Error('independent protocol occurrence');

			for (const [error, expected] of [
				[retryable, 5],
				[
					new PersistenceError('DATABASE_TRANSACTION_UNKNOWN', {
						cause: retryable,
						data: 'unknown',
					}),
					1,
				],
				[
					new PersistenceError('DATABASE_OPERATION_FAILED', {
						cause: retryable,
						data: 'committed',
					}),
					1,
				],
				[new AggregateError([retryable, independent], 'independent protocol failures'), 1],
			] as const) {
				failure = error;
				attempts = 0;
				const before = statements;

				const rejected = await outbox.processNext().catch((caught: unknown) => caught);

				expect(rejected).toBe(error);
				expect(attempts).toBe(expected);
				expect(statements).toBe(before);
				expect(effects).toBe(0);

				if (error instanceof AggregateError) {
					expect(error.errors).toEqual([retryable, independent]);
				}
			}

			// This is an explicit invocation-boundary protocol fault, not a native
			// COMMIT/ACK, lost connection, quarantine or disposition witness.
			failure = undefined;
			const beforeRecovery = statements;

			expect(await outbox.processNext()).toBe(false);
			expect(statements).toBeGreaterThan(beforeRecovery);
		} finally {
			await owner.close();
		}
	}, 'b2_sqlobx');
});
