import { describe, expect, spyOn, test } from 'bun:test';

import { SQL } from 'bun';

import { createPersistenceInvocation } from '#bootstrap/persistenceInvocation';
import type { ApplicationConfig } from '#core/contracts/application';
import type { PersistenceInvocation } from '#core/contracts/persistence';
import { databaseUnavailable, PersistenceError } from '#core/database/errors';
import type { TransactionSession } from '#core/database/session';
import { createSqlOutboxBindings, type DurableListener } from '#core/events/outbox/index';
import { Logger, runWithLogger } from '#core/logging/logger';

import { createOutboxMigration } from '../../src/core/events/outbox/migration';
import { DATABASE_NOW } from '../../src/core/events/outbox/support';
import { currentWorkspace } from '../../src/core/workspace/workspaceContext';
import { bounded, deferred } from '../fixtures/applicationOwnershipSupport';
import { isolatedConnection, withIsolatedPostgres } from '../helpers/isolatedPostgres';
import {
	createNativePersistenceApplication,
	sessionSql,
} from '../helpers/nativePersistenceApplication';
import { createOperationsRole } from '../helpers/operationsRole';
import { type OutboxFixture, withOutboxes } from '../helpers/outboxApplication';
import { refusedSqlError } from '../helpers/refusedSqlError';

const workspace = { id: 42, slug: 'outbox', plan: 'free' as const, region: 'eu' as const };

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

/** Resolves once `signal` aborts. */
function aborted(signal: AbortSignal): Promise<void> {
	return new Promise((resolve) => {
		signal.addEventListener('abort', () => resolve(), { once: true });

		if (signal.aborted) {
			resolve();
		}
	});
}

/** Resolves once the database shows what a test waits for. */
async function until(reached: () => Promise<boolean>): Promise<void> {
	while (!(await reached())) {
		await Bun.sleep(10);
	}
}

function occurrences(error: unknown): unknown[] {
	return error instanceof AggregateError ? error.errors.flatMap(occurrences) : [error];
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

/** The server's reply to a wrong password (SQLSTATE 28P01), from the fixture's own server. */
async function rejectedLoginError(): Promise<unknown> {
	const url = new URL(process.env.MIGRATION_DATABASE_URL ?? '');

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

/** The outbox worker's own pause timers (not leases or transport timers), by their delay. */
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
				workspaces: false,
				invoke: async () => {
					throw new Error('Malformed bindings must not invoke storage');
				},
				listeners: {} as never,
			}),
		).toThrow('Durable listeners must be an array.');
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

	test('a stop while a delivery is claimed leaves the pending row unchanged', async () => {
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

				const stop = new AbortController();

				fixture.faults.afterExecute = (policy, _statement, rows) => {
					if (policy === 'outbox.claim') {
						stop.abort();
					}

					return rows;
				};

				await outbox.work({ signal: stop.signal });
				expect(stop.signal.aborted).toBe(true);
				expect(await fixture.delivery()).toEqual(before);
				expect(deliveries).toBe(0);
			},
		);
	});

	test('a stop while the claim commits lets the claimed delivery finish', async () => {
		let listenerAborted: boolean | undefined;

		const stop = new AbortController();

		await withOutboxes(
			[
				{
					listeners: [
						listener(async (_, { signal }) => {
							listenerAborted = signal.aborted;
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
				fixture.faults.beforeCommit = (policy) => {
					if (policy === 'outbox.claim') {
						stop.abort();
					}
				};

				expect(await outbox.processNext({ signal: stop.signal })).toBe(true);
				expect(stop.signal.aborted).toBe(true);
				expect(listenerAborted).toBe(false);
				expect((await fixture.delivery())[0]?.status).toBe('completed');
			},
		);
	});

	test('a stop while the outcome is recorded still records it', async () => {
		let deliveries = 0;

		const stop = new AbortController();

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
						stop.abort();
					}
				};

				expect(await outbox.processNext({ signal: stop.signal })).toBe(true);
				expect(stop.signal.aborted).toBe(true);
				expect(deliveries).toBe(1);
				expect((await fixture.delivery())[0]?.status).toBe('completed');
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
	test('inspection observes terminal failure and retry without implementing retry itself', async () => {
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
				await outbox.retry('order:1', 'receipt');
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
						workspaceId: null,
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
					await outbox.publish(selected, 'orders.created', 1, { workspaceId: null });
					throw new Error('rollback');
				}),
			).rejects.toThrow('rollback');
			expect(await delivery()).toEqual([]);
			await fixture.transaction(async (selected) => {
				await expect(
					selected.transaction(async (selected) => {
						await outbox.publish(selected, 'orders.created', 2, { workspaceId: null });
						throw new Error('nested');
					}),
				).rejects.toThrow('nested');
				await outbox.publish(selected, 'orders.created', 3, { workspaceId: null });
				await expect(outbox.processNext()).rejects.toThrow('outside business transactions');
				await expect(outbox.retry('order:1', 'receipt')).rejects.toThrow(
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
						outbox.publish(selected, 'orders.created', {}, { workspaceId: null }),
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
				outbox.publish(expired, 'orders.created', {}, { workspaceId: null }),
			).rejects.toThrow();
			await expect(outbox.getDelivery(expired, 'order:1', 'receipt')).rejects.toThrow();
			expect(await fixture.delivery()).toEqual([]);
		});
	});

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
							{ id: 'order:1', version: 2, workspaceId: null },
						),
					),
				).rejects.toThrow('Conflicting');
			},
		);
	});
	test('an event is recorded once for each of its listeners and no other', async () => {
		const named = (name: string, event = 'orders.created') => ({
			name,
			event,
			handle: async () => {},
		});

		await withOutboxes(
			[
				{
					maxAttempts: 3,
					listeners: [
						named('first'),
						named('other', 'orders.cancelled'),
						named('second'),
						named('third'),
					],
				},
			],
			async (fixture) => {
				const [outbox] = fixture.outboxes;

				if (!outbox) {
					throw Error('Missing fixture coordinator');
				}

				await fixture.publish(outbox);
				expect(
					await fixture.db.unsafe(
						`SELECT listener_name, status, attempts, max_attempts, available_at = created_at AS due
						FROM strata_outbox_delivery JOIN strata_outbox_event ON id = event_id ORDER BY listener_name`,
					),
				).toEqual(
					['first', 'second', 'third'].map((listener_name) => ({
						listener_name,
						status: 'pending',
						attempts: 0,
						max_attempts: 3,
						due: true,
					})),
				);

				// The same id names another event: neither its name nor its workspace may change.
				await expect(
					fixture.transaction((selected) =>
						outbox.publish(selected, 'orders.cancelled', { amount: 100 }, { id: 'order:1' }),
					),
				).rejects.toThrow('Conflicting');
				await expect(
					fixture.publish(outbox, 'order:1', { amount: 100 }, workspace.id),
				).rejects.toThrow('Conflicting');
				await fixture.publish(outbox, 'order:2', { amount: 100 }, workspace.id);
				await expect(fixture.publish(outbox, 'order:2')).rejects.toThrow('Conflicting');
				expect(await fixture.publish(outbox, 'order:2', { amount: 100 }, workspace.id)).toBe(
					'order:2',
				);
				expect(await fixture.delivery()).toHaveLength(6);
			},
		);
	});
	test.each([1, 3])(
		'a publication takes two statements with %i listeners, as a duplicate does',
		async (count) => {
			await withIsolatedPostgres(async (database) => {
				const binding = createSqlOutboxBindings({
					invoke: async () => {
						throw new Error('Publishing must not invoke persistence.');
					},
					connection: 'main',
					workspaces: false,
					listeners: Array.from({ length: count }, (_, index) =>
						listener(async () => {}, `listener-${index}`),
					),
				});

				let statements = 0;

				const owner = await createNativePersistenceApplication(
					{ preparation: [binding.token], main: isolatedConnection(database) },
					() => {
						statements++;
					},
					binding.services,
				);

				try {
					const outbox = await owner.application.run((scope) => scope.resolve(binding.token));

					await owner.run((db) => createOutboxMigration('counted').up(sessionSql(db)));

					for (let publication = 0; publication < 2; publication++) {
						await owner.run((db) =>
							db.transaction(async (selected) => {
								const before = statements;

								await outbox.publish(selected, 'orders.created', {}, { id: 'order:1' });
								expect(statements - before).toBe(2);
							}),
						);
					}
				} finally {
					await owner.close();
				}
			}, 'b2_sqlobx');
		},
	);
	test.each(['same', 'different', 'rolled back'] as const)(
		'two transactions publish one id at once: %s',
		async (first) => {
			const listeners = [listener(async () => {}), listener(async () => {}, 'second')];

			await withIsolatedPostgres(async (database) => {
				// Two publications hold a connection each; the third sees the second one wait.
				const connection = isolatedConnection(database, 3);

				const publications = async (fixture: OutboxFixture) => {
					const [outbox] = fixture.outboxes;

					if (!outbox) {
						throw Error('Missing fixture coordinator');
					}

					const published = deferred();

					const release = deferred();

					const holder = fixture
						.transaction(async (selected) => {
							await outbox.publish(selected, 'orders.created', { amount: 100 }, { id: 'order:1' });
							published.resolve();
							await release.promise;

							if (first === 'rolled back') {
								throw new Error('rolled back');
							}
						})
						.then(
							() => 'committed',
							() => 'rolled back',
						);

					await bounded(published.promise);
					const waiter = fixture
						.publish(outbox, 'order:1', { amount: first === 'different' ? 200 : 100 })
						.then(
							(id) => id,
							(error: Error) => error.message,
						);

					await bounded(
						until(async () => {
							const [row] = await fixture.db.unsafe<{ waiting: boolean }>(
								`SELECT EXISTS (SELECT 1 FROM pg_stat_activity
								WHERE datname = current_database() AND wait_event_type = 'Lock') AS waiting`,
							);

							return row?.waiting === true;
						}),
					);
					release.resolve();

					expect(await holder).toBe(first === 'rolled back' ? 'rolled back' : 'committed');
					expect(await waiter).toBe(
						first === 'different' ? 'Conflicting durable event ID.' : 'order:1',
					);
					expect(await fixture.delivery()).toHaveLength(2);
				};

				await withOutboxes([{ listeners }], publications, { connection });
			}, 'b2_sqlobx');
		},
	);
	test('a workspace deleted around a publication leaves no event behind', async () => {
		await withOutboxes([{ listeners: [listener(async () => {})] }], async (fixture) => {
			const [outbox] = fixture.outboxes;

			if (!outbox) {
				throw Error('Missing fixture coordinator');
			}

			// An application with workspaces ties its events to them like this.
			await fixture.db.unsafe('CREATE TABLE workspaces (id BIGINT PRIMARY KEY)');
			await fixture.db.unsafe(
				'ALTER TABLE strata_outbox_event ADD FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE',
			);
			await fixture.db.unsafe('INSERT INTO workspaces VALUES ($1)', [workspace.id]);

			const published = deferred();

			const release = deferred();

			const publication = fixture.transaction(async (selected) => {
				await outbox.publish(selected, 'orders.created', 1, { id: 'order:1' });
				published.resolve();
				await release.promise;
			}, workspace.id);

			await bounded(published.promise);
			const deletion = fixture.db.unsafe('DELETE FROM workspaces WHERE id = $1', [workspace.id]);

			release.resolve();
			await publication;
			await deletion;
			expect(await fixture.db.unsafe('SELECT id FROM strata_outbox_event')).toEqual([]);
			expect(await fixture.delivery()).toEqual([]);
			await expectNativeFailure(
				fixture.publish(outbox, 'order:2', 1, workspace.id),
				'violates foreign key constraint',
			);
			expect(await fixture.delivery()).toEqual([]);
		});
	});
	test('failed listeners retain bounded errors and retry does not repeat completed listeners', async () => {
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
				await outbox.retry('order:1', 'receipt');
				await outbox.retry('order:1', 'second');
				await outbox.processNext();
				expect(calls).toEqual(['receipt', 'second']);
			},
		);
	});
	test('a listener that fails while the application stops is in the log', async () => {
		const logs: string[] = [];

		const logger = new Logger('outbox', { sink: { write: (line) => void logs.push(line) } });

		let stopped: Promise<unknown> | undefined;

		let fixture: OutboxFixture | undefined;

		await withOutboxes(
			[
				{
					listeners: [
						listener(async () => {
							stopped = fixture?.application.stop();

							throw new Error('provider-secret');
						}),
					],
				},
			],
			async (current) => {
				fixture = current;
				const [outbox] = current.outboxes;

				if (!outbox) {
					throw Error('Missing fixture coordinator');
				}

				await current.publish(outbox);
				await bounded(
					runWithLogger(logger, () => outbox.work({ signal: new AbortController().signal })),
				);
				await stopped;

				expect(logs.join('')).not.toContain('provider-secret');
				expect(logs.map((line) => JSON.parse(line))).toEqual([
					expect.objectContaining({
						level: 'warn',
						message: 'Outbox delivery failed and could not be recorded',
						listener: 'receipt',
						attempt: 1,
						reason: 'listener_failed',
					}),
				]);
			},
		);
	});
	test('retry schedule persists across worker reconstruction', async () => {
		await withOutboxes(
			[
				{
					retryDelayMs: 60_000,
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

				const { publish, delivery, db } = fixture;

				await publish(outbox);
				const [before] = await db.unsafe<{ now: number }>(`SELECT ${DATABASE_NOW} AS now`);

				expect(await outbox.processNext()).toBe(true);
				const [due] = await db.unsafe<{ earliest: boolean; latest: boolean }>(
					`SELECT available_at >= $1::bigint + 60000 AS earliest, available_at <= ${DATABASE_NOW} + 60000 AS latest
					FROM strata_outbox_delivery`,
					[before?.now],
				);

				expect(due).toEqual({ earliest: true, latest: true });
				expect(await restarted.processNext()).toBe(false);
				expect((await delivery())[0]).toMatchObject({ status: 'pending', attempts: 1 });
				await db.unsafe('UPDATE strata_outbox_delivery SET available_at = available_at - 60000');
				expect(await restarted.processNext()).toBe(true);
				expect((await delivery())[0]).toMatchObject({ status: 'completed', attempts: 2 });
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
				const logs: string[] = [];

				const logger = new Logger('outbox', { sink: { write: (line) => void logs.push(line) } });

				expect(await runWithLogger(logger, () => outbox.processNext())).toBe(true);
				expect((await delivery())[0]?.error_code).toBe('attempts_exhausted');
				expect(logs.map((line) => JSON.parse(line))).toEqual([
					expect.objectContaining({
						level: 'error',
						message: 'Outbox delivery failed',
						eventId: 'order:1',
						listener: 'receipt',
						attempt: 1,
						maxAttempts: 1,
						reason: 'attempts_exhausted',
						nextDelayMs: null,
					}),
				]);
				await outbox.retry('order:1', 'receipt');
				await outbox.processNext();
				expect((await delivery())[0]?.status).toBe('completed');
			},
		);
	});
	test('renewal keeps a slow listener owned while another worker polls', async () => {
		const release = deferred();

		await withOutboxes(
			[
				{ leaseMs: 3_000, listeners: [listener(() => release.promise)] },
				{ listeners: [listener(async () => {})] },
			],
			async ({ outboxes, db, publish, delivery }) => {
				const [owner, contender] = outboxes;

				if (!owner || !contender) {
					throw Error('Missing fixture coordinator');
				}

				const leases = () =>
					db.unsafe<{ lease_until: string | null }>(
						'SELECT lease_until FROM strata_outbox_delivery',
					);

				await publish(owner);
				const running = owner.processNext();

				try {
					await until(async () => (await leases())[0]?.lease_until != null);
					const first = Number((await leases())[0]?.lease_until);

					await until(async () => Number((await leases())[0]?.lease_until) > first);
					expect(await contender.processNext()).toBe(false);
				} finally {
					release.resolve();
					await running;
				}
				expect((await delivery())[0]).toMatchObject({ status: 'completed', attempts: 1 });
			},
		);
	});

	test('renewal cannot revive a lease that expired while waiting for the row lock', async () => {
		const entered = deferred();

		const release = deferred();

		await withOutboxes(
			[
				{
					leaseMs: 900,
					listeners: [
						listener(async (_, { signal }) => {
							entered.resolve();
							await Promise.race([aborted(signal), release.promise]);
						}),
					],
				},
				{ listeners: [listener(async () => {})] },
			],
			async ({ outboxes, db, transaction, publish, delivery }) => {
				const [owner, contender] = outboxes;

				if (!owner || !contender) {
					throw Error('Missing fixture coordinator');
				}

				await publish(owner);
				const running = owner.processNext();

				await entered.promise;
				const leases = 'SELECT lease_until FROM strata_outbox_delivery FOR UPDATE';

				let lease: unknown[] = [];

				// Another session holds the row from before the renewal until after the lease has run out.
				await transaction(async (selected) => {
					const holder = sessionSql(selected);

					lease = await holder.unsafe(leases);
					await until(async () => {
						const [state] = await holder.unsafe<{ expired: boolean }>(
							`SELECT lease_until < ${DATABASE_NOW} AND EXISTS (
								SELECT 1 FROM pg_stat_activity
								WHERE datname = current_database() AND wait_event_type = 'Lock'
							) AS expired FROM strata_outbox_delivery`,
						);

						return state?.expired === true;
					});
				});

				try {
					// This read waits for the renewal, which came first, to let go of the row.
					expect(await db.unsafe(leases)).toEqual(lease);
					// The owner looks once more before it gives up, and a claim passes over a locked row.
					await until(() => contender.processNext());
				} finally {
					release.resolve();
					await running;
				}
				expect((await delivery())[0]).toMatchObject({ status: 'completed', attempts: 2 });
			},
		);
	});

	test.each([
		['stops its listener', { leaseMs: 90 }, (signal: AbortSignal) => aborted(signal)],
		['cannot record its outcome', {}, (_signal: AbortSignal, taken: Promise<void>) => taken],
	] as const)(
		'a worker whose delivery another one took over %s, and leaves the row alone',
		async (_name, options, end) => {
			const entered = deferred();

			const taken = deferred();

			await withOutboxes(
				[
					{
						...options,
						listeners: [
							listener(async (_, { signal }) => {
								entered.resolve();
								await end(signal, taken.promise);
							}),
						],
					},
				],
				async ({ outboxes: [outbox], db, publish, delivery }) => {
					if (!outbox) {
						throw Error('Missing fixture coordinator');
					}

					await publish(outbox);
					const processing = outbox.processNext();

					await entered.promise;
					// Retried by an operator and claimed again: the same attempt, with another token.
					const owned = await db.unsafe(
						`UPDATE strata_outbox_delivery SET lease_token = 'new-owner',
							lease_until = lease_until + 3600000 RETURNING *`,
					);

					expect(owned).toMatchObject([{ status: 'processing', attempts: 1 }]);
					taken.resolve();
					await processing;
					expect<unknown>(await delivery()).toEqual(owned);
				},
			);
		},
	);
	test('captured workspace is resolved and missing/incorrect workspaces fail closed', async () => {
		const seen: number[] = [];

		await withOutboxes(
			[
				{
					maxAttempts: 1,
					resolveWorkspace: async () => workspace,
					listeners: [
						listener(async (event) => {
							seen.push(Number(event.workspaceId));
						}),
					],
				},
				{
					maxAttempts: 1,
					resolveWorkspace: async () => null,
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

				await publish(outbox, 'order:1', { amount: 100 }, workspace.id);
				await outbox.processNext();
				expect(seen).toEqual([42]);

				await publish(unavailable, 'order:2', { amount: 100 }, workspace.id);
				await unavailable.processNext();
				expect((await delivery())[1]?.status).toBe('failed');
			},
		);
	});
	test('listeners run as a detached workspace snapshot, not the resolver object', async () => {
		const shared = { id: workspace.id, slug: 'shared', metadata: { plan: 'pro' } };

		const seen: unknown[] = [];

		await withOutboxes(
			[
				{
					maxAttempts: 1,
					resolveWorkspace: async () => shared,
					listeners: [
						listener(async () => {
							// A resolver cache handing the same object to other work mutates it.
							shared.id = 99;
							shared.metadata.plan = 'free';
							const active = currentWorkspace();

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

				await fixture.publish(outbox, 'order:1', { amount: 100 }, workspace.id);
				await outbox.processNext();
				expect(seen).toEqual([
					{ id: workspace.id, slug: 'shared', metadata: { plan: 'pro' } },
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
	test('a stop leaves the delivery in hand to finish and takes no other', async () => {
		const stop = new AbortController();

		let listenerAborted: boolean | undefined;

		await withOutboxes(
			[
				{
					listeners: [
						listener(async (_, { signal }) => {
							stop.abort();
							listenerAborted = signal.aborted;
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
				await outbox.work({ signal: stop.signal });
				expect(listenerAborted).toBe(false);
				expect((await delivery())[0]?.status).toBe('completed');
				await expect(outbox.processNext({ signal: stop.signal })).rejects.toBe(stop.signal.reason);
				await outbox.work({ signal: stop.signal });
			},
		);
	});

	test('a stop wakes an idle worker loop from a long poll', async () => {
		await withOutboxes([{ listeners: [listener(async () => {})] }], async (fixture) => {
			const [outbox] = fixture.outboxes;

			if (!outbox) {
				throw Error('Missing fixture coordinator');
			}

			const idle = new AbortController();

			const running = outbox.work({ signal: idle.signal, pollMs: 10_000 });

			await Bun.sleep(5);
			idle.abort();
			await running;
		});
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
							total: rest.outages,
						};
					});

				let failing = 0;

				let reached = Promise.withResolvers<void>();

				// Polls fail before any SQL, as when the database is down; then one reaches it again.
				fixture.faults.beforeInvoke = (envelope) => {
					if (envelope.actor?.kind !== 'system' || envelope.actor.policy !== 'outbox.claim') {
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
							message: 'Outbox database is unavailable',
							errorName: 'PostgresError',
							codes: ['ERR_POSTGRES_CONNECTION_REFUSED'],
							total: 1,
						},
						{
							level: 'warn',
							message: 'Outbox database is available again',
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
							message: 'Outbox database is unavailable',
							errorName: 'PostgresError',
							codes: ['ERR_POSTGRES_CONNECTION_REFUSED'],
							total: 3,
						},
						{
							level: 'warn',
							message: 'Outbox database is available again',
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

						if (line.includes('Outbox database is available again')) {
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
					envelope.actor.policy === 'outbox.claim'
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
						message: 'Outbox database is unavailable',
						errorName: 'PostgresError',
						codes: ['ERR_POSTGRES_AUTHENTICATION_FAILED'],
					},
					{ message: 'Outbox database is available again' },
				]);
				expect(lines.join('\n')).not.toContain('synthetic-db-password');
			} finally {
				controller.abort();
				await running.catch(() => {});
				next = Promise.withResolvers<void>();
			}
		});
	});

	test('the worker waits while its login may open no connection', async () => {
		await withIsolatedPostgres(async (database) => {
			const admin = new SQL({ url: database.url, max: 1 });

			// PostgreSQL applies no limit to a superuser.
			const login = await createOperationsRole(database.url);

			await admin.unsafe(`GRANT CREATE ON SCHEMA public TO ${login.role}`);

			const handled: string[] = [];

			let next = Promise.withResolvers<void>();

			try {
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

						let claims = 0;

						fixture.faults.beforeInvoke = (envelope) => {
							if (envelope.actor?.kind === 'system' && envelope.actor.policy === 'outbox.claim') {
								claims++;
							}
						};

						const controller = new AbortController();

						await fixture.publish(outbox, 'order:1');

						const running = runWithLogger(new Logger('outbox', { sink: { write() {} } }), () =>
							outbox.work({ signal: controller.signal, pollMs: 1 }),
						);

						const ended = running.then(() => {
							throw new Error('The worker ended.');
						});

						try {
							await bounded(Promise.race([next.promise, ended]), 'the first delivery');
							await admin.unsafe(`ALTER ROLE ${login.role} CONNECTION LIMIT 0`);
							await admin.unsafe(
								'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename = $1',
								[login.role],
							);
							// The first of these can still meet the connection that has ended.
							const refused = claims + 4;

							await bounded(
								Promise.race([until(async () => claims >= refused), ended]),
								'claims that are refused',
							);
							next = Promise.withResolvers();
							await admin.unsafe(`ALTER ROLE ${login.role} CONNECTION LIMIT -1`);
							// PostgreSQL can still refuse a connection while it closes the refused ones.
							await bounded(
								until(() =>
									fixture.publish(outbox, 'order:2').then(
										() => true,
										() => false,
									),
								),
								'a publication',
							);
							await bounded(Promise.race([next.promise, ended]), 'the second delivery');
							expect(handled).toEqual(['order:1', 'order:2']);
						} finally {
							controller.abort();
							await running.catch(() => {});
						}
					},
					{ connection: { url: login.url, max: 2 } },
				);
			} finally {
				await admin.unsafe(`DROP OWNED BY ${login.role}`);
				await admin.close();
				await login.drop();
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
			).toBe('Outbox database is unavailable');
			// The loop is now waiting a 60 s backoff; cancellation ends it at once.
			controller.abort();
			await bounded(running, 'worker stops during its outage backoff');
		});
	});

	test.each(['refused', 'unanswered', 'rolled back'] as const)(
		'a stop while a claim waits for the database ends the worker quietly: %s',
		async (outcome) => {
			const lost = await refusedSqlError();

			await withOutboxes([{ listeners: [listener(async () => {})] }], async (fixture) => {
				const [outbox] = fixture.outboxes;

				if (!outbox) {
					throw Error('Missing fixture coordinator');
				}

				const controller = new AbortController();

				let claims = 0;

				// The signal arrives while the claim waits; then the wait ends with the failure.
				const failWith = (failure: unknown) => (policy: string) => {
					if (policy !== 'outbox.claim') {
						return undefined;
					}

					claims++;
					controller.abort();

					return failure;
				};

				if (outcome === 'unanswered') {
					fixture.faults.unknownBegin = failWith(lost);
				} else {
					fixture.faults.beforeBegin = failWith(
						outcome === 'refused'
							? lost
							: Object.assign(new Error('serialization abort'), {
									errno: '40001',
									code: 'ERR_POSTGRES_SERVER_ERROR',
								}),
					);
				}

				await expect(
					bounded(outbox.work({ signal: controller.signal, pollMs: 60_000 }), 'worker stops'),
				).resolves.toBeUndefined();
				expect(claims).toBe(1);
			});
		},
	);

	test('a failure that is not a lost database still ends the worker loop', async () => {
		await withOutboxes([{ listeners: [listener(async () => {})] }], async (fixture) => {
			const [outbox] = fixture.outboxes;

			if (!outbox) {
				throw Error('Missing fixture coordinator');
			}

			const failure = new Error('not a connection failure');

			fixture.faults.beforeInvoke = (envelope) => {
				if (envelope.actor?.kind === 'system' && envelope.actor.policy === 'outbox.claim') {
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
		expect(databaseUnavailable({ code: 'ERR_POSTGRES_POOL_TIMEOUT' })).toBe(true);
		expect(databaseUnavailable(new AggregateError([wrapped, shutdown]))).toBe(true);
		expect(
			databaseUnavailable(
				new PersistenceError('DATABASE_TRANSACTION_FAILED', {
					cause: new AggregateError([wrapped, refused]),
				}),
			),
		).toBe(true);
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
						outbox.publish(selected, 'orders.created', 1, { workspaceId: null }),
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
			let reason: unknown;

			let expire = async () => {};

			await withOutboxes(
				[
					{
						maxAttempts: 1,
						leaseMs: 1_500,
						listeners: [
							listener(async (_, { signal }) => {
								await aborted(signal);
								reason = signal.reason;
								await expire();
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

					await db.unsafe(
						"CREATE FUNCTION reject_renew() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'renew unavailable'; END $$",
					);
					await db.unsafe(
						"CREATE TRIGGER reject_renew BEFORE UPDATE ON strata_outbox_delivery FOR EACH ROW WHEN (OLD.status='processing' AND NEW.lease_until > OLD.lease_until) EXECUTE FUNCTION reject_renew()",
					);

					if (expires) {
						expire = async () => {
							await db.unsafe('UPDATE strata_outbox_delivery SET lease_until = 1');
						};
					}

					await publish(outbox);
					expect(await outbox.processNext()).toBe(true);
					expect(reason).toEqual(new Error('Outbox lease renewal failed.'));

					if (expires) {
						expect((await delivery())[0]?.status).toBe('processing');
						expect(await outbox.processNext()).toBe(true);
					}

					expect((await delivery())[0]).toMatchObject({
						status: 'failed',
						attempts: 1,
						error_code: expires ? 'attempts_exhausted' : 'lease_renewal_failed',
					});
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
				[{ signal, concurrency: 0 }, 'concurrency must be a positive integer'],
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

	test('a stop during finish backoff does not give up recording the delivery', async () => {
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

				let attempts = 0;

				faults.beforeBegin = (policy) => {
					if (policy !== 'outbox.finish') {
						return undefined;
					}

					if (attempts++ > 0) {
						return undefined;
					}

					return Object.assign(new Error('Finish transaction serialization abort'), {
						code: 'ERR_POSTGRES_SERVER_ERROR',
						errno: '40001',
					});
				};
				const sleep = Bun.sleep.bind(Bun);

				const backoff = spyOn(Bun, 'sleep').mockImplementation(async (duration) => {
					if (attempts === 1 && duration === 10) {
						stop.abort();
					}

					await sleep(duration);
				});

				try {
					expect(await outbox.processNext({ signal: stop.signal })).toBe(true);
					expect(stop.signal.aborted).toBe(true);
					expect(attempts).toBe(2);
					expect(effects).toBe(1);
					expect((await delivery())[0]?.status).toBe('completed');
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
						outbox.publish(database as never, 'orders.created', 1, { workspaceId: null }),
					),
				).rejects.toThrow('transaction');
				await expect(publish(outbox, 'bad id')).rejects.toThrow('identifier');
				await expect(publish(outbox, 'valid', undefined)).rejects.toThrow('oversized');
				await expect(
					fixture.transaction((selected) =>
						outbox.publish(selected, 'orders.created', undefined, { workspaceId: null }),
					),
				).rejects.toThrow('payload');
				await expect(
					fixture.transaction((selected) =>
						outbox.publish(selected, 'missing', 1, { workspaceId: null }),
					),
				).rejects.toThrow('No durable');
				await expect(
					fixture.transaction((selected) =>
						outbox.publish(selected, 'orders.created', 1, { version: 0, workspaceId: null }),
					),
				).rejects.toThrow('positive integer');
				expect(() =>
					createSqlOutboxBindings({
						invoke: fixture.invoke,
						connection: 'main',
						workspaces: false,
						listeners: [listener(async () => {}), listener(async () => {})],
					}),
				).toThrow('unique');
			},
		);
	});
});

test.each([
	[{ leaseMs: 10 }, 'leaseMs must be at least 30 milliseconds.'],
	[{ leaseMs: 0 }, 'leaseMs must be a positive integer.'],
	[{ maxAttempts: 0 }, 'maxAttempts must be a positive integer.'],
	[{ retryDelayMs: 1.5 }, 'retryDelayMs must be a positive integer.'],
	[{ maxPayloadBytes: -1 }, 'maxPayloadBytes must be a positive integer.'],
])('an application with the outbox setting %j does not start', async (setting, message) => {
	const failure = await withOutboxes([{ ...setting, listeners: [] }], () => {}).catch(
		(error: unknown) => error,
	);

	expect(Bun.inspect(failure)).toContain(message);
});

test('public outbox declarations refuse inert malformed listener metadata', () => {
	let effects = 0;

	const invoke = async () => {
		effects++;
		throw new Error('Invalid declarations must never invoke application work');
	};

	const options = { invoke, connection: 'main', workspaces: false, listeners: [] };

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
			workspaces: false,
			listeners: [listener(async () => {})],
		});

		let statements = 0;

		const owner = await createNativePersistenceApplication(
			{
				preparation: [binding.token],
				main: isolatedConnection(database),
			},
			() => {
				statements++;
			},
			binding.services,
		);

		canonical = createPersistenceInvocation(owner.application);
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

				// Malformed workspaces never reach the outbox: admission rejects the envelope.
				await expect(
					canonical({ kind: 'command', workspace: origin as never }, () => {
						throw new Error('must not run');
					}),
				).rejects.toThrow(
					/Execution workspace requires a positive integer id|Unknown execution data/,
				);
				expect(statements).toBe(before);
			}

			let getterEffects = 0;

			const accessor = Object.defineProperty({}, 'workspaceId', {
				get() {
					getterEffects++;

					return 42;
				},
			});

			await canonical({ kind: 'command', workspace: { id: 42 } }, (ports) =>
				ports.database.transaction(async (selected) => {
					for (const options of [Object.create({ workspaceId: 42 }), accessor]) {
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
						outbox.publish(selected, 'orders.created', {}, { workspaceId: 43 }),
					).rejects.toThrow('Outbox publication workspace must match its immutable execution.');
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
							outbox.publish(selected, value as never, {}, { workspaceId: 42 }),
						).rejects.toThrow('Invalid durable event/listener identifier.');
						await expect(
							outbox.publish(
								selected,
								'orders.created',
								{},
								{ workspaceId: 42, id: value as never },
							),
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
						text: 'SELECT id,workspace_id::int AS workspace_id FROM strata_outbox_event',
						params: [],
					}),
				).toEqual([{ id: 'valid-origin', workspace_id: 42 }]);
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

test('delegated original invocation protocol faults bound retries and preserve unknown or committed errors without listener effects', async () => {
	await withIsolatedPostgres(async (database) => {
		let canonical: PersistenceInvocation;

		let failure: unknown;

		let attempts = 0;

		let effects = 0;

		let statements = 0;

		const binding = createSqlOutboxBindings({
			connection: 'main',
			workspaces: false,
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
				preparation: [binding.token],
				main: isolatedConnection(database),
			},
			() => {
				statements++;
			},
			binding.services,
		);

		canonical = createPersistenceInvocation(owner.application);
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
