import { describe, expect, test } from 'bun:test';
import assert from 'node:assert/strict';

/**
 * A statement whose execution signal aborts is cancelled on the server. Every wait here is an
 * advisory lock another connection holds, so a statement stays running until it is cancelled or
 * the test lets it through.
 */
import { SQL } from 'bun';

import { createDatabaseBindings } from '#core/database/bindings';
import { PersistenceError } from '#core/database/errors';
import { DATABASE_SESSION_TOKEN } from '#core/database/tokens';
import { createApplication } from '#core/runtime/application';

import { createBunSqlPool } from '../../src/core/database/postgresNative';
import {
	createRawPostgresPool,
	createRawPostgresPoolFromNative,
} from '../../src/core/database/rawPostgres';
import { transactionOpenedWith } from '../../src/core/database/transactionOpening';
import { bounded, deferred, pending, rejected } from '../fixtures/applicationOwnershipSupport';
import { type CancelProxy, cancelProxy } from '../helpers/cancelProxy';
import { type IsolatedPostgres, withIsolatedPostgres } from '../helpers/isolatedPostgres';

const COUNT = { text: 'SELECT count(*)::integer AS count FROM effects', params: [] };

/** With these two, a COMMIT that follows an insert waits for advisory lock 2. */
const WAIT_AT_COMMIT = `CREATE CONSTRAINT TRIGGER wait_at_commit AFTER INSERT ON effects
	DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION wait_at_commit()`;

const DEFER_AT_COMMIT = `CREATE FUNCTION wait_at_commit() RETURNS trigger LANGUAGE plpgsql AS
	'BEGIN PERFORM pg_advisory_xact_lock(2); RETURN NULL; END'`;

const insert = (value: number) => ({
	text: 'INSERT INTO effects SELECT $1::integer',
	params: [value],
});

/** Inserts `value`, but only once the advisory lock `key` is free. */
const insertAfter = (key: number, value: number) => ({
	text: 'INSERT INTO effects SELECT $1::integer FROM pg_advisory_xact_lock($2)',
	params: [value, key],
});

async function until(condition: () => Promise<boolean>, label: string): Promise<void> {
	const deadline = performance.now() + 5_000;

	while (!(await condition())) {
		assert.ok(performance.now() < deadline, label);
		await Bun.sleep(2);
	}
}

/** The database, a second connection that holds locks and watches, and the table. */
function withLocks(work: (database: IsolatedPostgres, locks: Locks) => Promise<void>) {
	return withIsolatedPostgres(async (database) => {
		const holder = new SQL({ url: database.url, max: 1 });

		const watcher = new SQL({ url: database.url, max: 1 });

		const connection = await holder.reserve();

		const waiting = async () => {
			const [row] = await watcher`
				SELECT count(*)::integer AS count FROM pg_locks
				WHERE locktype = 'advisory' AND NOT granted AND database =
					(SELECT oid FROM pg_database WHERE datname = current_database())`;

			return Number(row.count);
		};

		try {
			await watcher`CREATE TABLE effects (value integer)`;
			await work(database, {
				hold: async (key) => {
					await connection`SELECT pg_advisory_lock(${key})`;
				},
				free: async (key) => {
					await connection`SELECT pg_advisory_unlock(${key})`;
				},
				waiting: () => until(async () => (await waiting()) > 0, 'no statement is waiting'),
				idle: () => until(async () => (await waiting()) === 0, 'a statement is still waiting'),
			});
		} finally {
			connection.release();
			await holder.end();
			await watcher.end();
		}
	});
}

interface Locks {
	hold(key: number): Promise<void>;
	free(key: number): Promise<void>;
	/** Resolves once a statement waits on an advisory lock. */
	waiting(): Promise<void>;
	/** Resolves once none does, although the lock is still held. */
	idle(): Promise<void>;
}

function application(url: string, postCommitTimeoutMs?: number) {
	return createApplication({
		providers: [],
		...(postCommitTimeoutMs === undefined ? {} : { postCommitTimeoutMs }),
		services: createDatabaseBindings({
			default: 'main',
			connections: { main: { url, max: 1 } },
		}),
	});
}

function command(signal?: AbortSignal, deadlineAtMs?: number) {
	return {
		kind: 'command' as const,
		actor: { kind: 'system' as const, policy: 'test.cancel' },
		...(signal ? { signal } : {}),
		...(deadlineAtMs === undefined ? {} : { deadlineAtMs }),
	};
}

describe('statement cancellation in an application', () => {
	for (const mode of [
		'statement',
		'transaction',
		'savepoint',
		'transaction opening',
		'unprepared opening',
	] as const) {
		test(`an aborted request cancels its running ${mode} and keeps nothing`, () =>
			withLocks(async (database, locks) => {
				const app = application(database.url);

				await app.start();

				try {
					await locks.hold(1);
					const request = new AbortController();

					const running = app.run<unknown>(command(request.signal), (scope) => {
						const db = scope.resolve(DATABASE_SESSION_TOKEN);

						if (mode === 'statement') {
							return db.execute(insertAfter(1, 1));
						}

						if (mode === 'transaction opening') {
							return transactionOpenedWith(db, insertAfter(1, 1), async () => {});
						}

						// Without parameters it is not sent behind BEGIN.
						if (mode === 'unprepared opening') {
							const wait = { text: 'SELECT pg_advisory_xact_lock(1)', params: [] };

							return transactionOpenedWith(db, wait, async () => {});
						}

						return db.transaction(async (tx) => {
							await tx.execute(insert(2));

							return mode === 'savepoint'
								? tx.transaction((nested) => nested.execute(insertAfter(1, 1)))
								: tx.execute(insertAfter(1, 1));
						});
					});

					const outcome = rejected(running);

					const reason = new Error('the client went away');

					await locks.waiting();
					request.abort(reason);
					await locks.idle();
					assert.equal(await outcome, reason);

					// The single pooled connection is free again, and nothing was committed.
					await expect(
						bounded(app.run((scope) => scope.resolve(DATABASE_SESSION_TOKEN).execute(COUNT))),
					).resolves.toEqual([{ count: 0 }]);
				} finally {
					await app.stop();
				}
			}));
	}

	test('a passed deadline cancels the running statement', () =>
		withLocks(async (database, locks) => {
			const app = application(database.url);

			await app.start();

			try {
				await locks.hold(1);
				const running = app.run(command(undefined, Date.now() + 1_500), (scope) =>
					scope.resolve(DATABASE_SESSION_TOKEN).execute(insertAfter(1, 1)),
				);

				const outcome = rejected(running);

				await locks.waiting();
				await locks.idle();
				assert.match(String(await outcome), /EXECUTION_DEADLINE/);
			} finally {
				await app.stop();
			}
		}));

	test('a COMMIT that is running when the request aborts still commits', () =>
		withLocks(async (database, locks) => {
			const app = application(database.url);

			await app.start();

			try {
				await app.run(async (scope) => {
					const db = scope.resolve(DATABASE_SESSION_TOKEN);

					await db.execute({ text: DEFER_AT_COMMIT, params: [] });
					await db.execute({ text: WAIT_AT_COMMIT, params: [] });
				});
				await locks.hold(2);
				const request = new AbortController();

				const running = app.run(command(request.signal), (scope) =>
					scope.resolve(DATABASE_SESSION_TOKEN).transaction((tx) => tx.execute(insert(1))),
				);

				const outcome = running.catch(() => {});

				await locks.waiting();
				request.abort(new Error('the client went away'));
				await locks.free(2);
				await bounded(outcome);

				await expect(
					app.run((scope) => scope.resolve(DATABASE_SESSION_TOKEN).execute(COUNT)),
				).resolves.toEqual([{ count: 1 }]);
			} finally {
				await app.stop();
			}
		}));

	for (const mode of ['statement', 'transaction'] as const) {
		test(`an abort while a ${mode} waits for the pool rejects with its reason`, () =>
			withLocks(async (database, locks) => {
				const app = application(database.url);

				await app.start();

				try {
					await locks.hold(1);
					const holding = app.run((scope) =>
						scope.resolve(DATABASE_SESSION_TOKEN).execute(insertAfter(1, 1)),
					);

					await locks.waiting();
					const request = new AbortController();

					const reason = new Error('the client went away');

					const queued = app.run(command(request.signal), (scope) => {
						const db = scope.resolve(DATABASE_SESSION_TOKEN);

						const running =
							mode === 'statement' ? db.execute(COUNT) : db.transaction((tx) => tx.execute(COUNT));

						setTimeout(() => request.abort(reason), 20);

						return running;
					});

					assert.equal(await bounded(rejected(queued)), reason);
					await locks.free(1);
					await bounded(holding);
				} finally {
					await app.stop();
				}
			}));
	}

	test('an abort while BEGIN is being answered rejects with its reason', () =>
		withLocks(async (database) => {
			const proxy = cancelProxy(database.url);

			const app = application(proxy.url);

			await app.start();

			try {
				// The connection is open before its replies are held.
				await app.run((scope) => scope.resolve(DATABASE_SESSION_TOKEN).execute(COUNT));
				const request = new AbortController();

				const reason = new Error('the client went away');

				let entered = false;

				const running = app.run(command(request.signal), (scope) => {
					proxy.holdReplies();

					return scope.resolve(DATABASE_SESSION_TOKEN).transaction(async () => {
						entered = true;
					});
				});

				const outcome = rejected(running);

				await Bun.sleep(50);
				request.abort(reason);
				proxy.deliver();

				assert.equal(await bounded(outcome), reason);
				assert.equal(entered, false);
			} finally {
				await app.stop();
				proxy.stop();
			}
		}));

	for (const mode of ['statement', 'transaction'] as const) {
		test(`a ${mode} that fails on its own as the request aborts is reported as that failure`, () =>
			withLocks(async (database, locks) => {
				const proxy = cancelProxy(database.url);

				const app = application(proxy.url);

				await app.start();

				try {
					proxy.holdCancels();
					await locks.hold(1);
					const request = new AbortController();

					const failing = {
						text: 'SELECT 1 / (pg_advisory_xact_lock($1)::text = $2)::int',
						params: [1, 'never'],
					};

					const running = app.run(command(request.signal), (scope) => {
						const db = scope.resolve(DATABASE_SESSION_TOKEN);

						return mode === 'statement'
							? db.execute(failing)
							: db.transaction((tx) => tx.execute(failing));
					});

					// The transaction's ROLLBACK waits until Bun gives up on the held cancel request.
					const outcome = running.then(
						() => 'completed',
						(error: unknown) => error,
					);

					await locks.waiting();
					request.abort(new Error('the client went away'));
					await bounded(proxy.cancelRequested());
					await locks.free(1);

					const error = await bounded(outcome, 'the failure', 10_000);

					assert.ok(error instanceof PersistenceError, String(error));
				} finally {
					proxy.forward();
					await app.stop();
					proxy.stop();
				}
			}));
	}

	test('a transaction whose statement outlived its cancel request commits nothing', () =>
		withLocks(async (database, locks) => {
			const proxy = cancelProxy(database.url);

			const app = application(proxy.url);

			await app.start();

			try {
				await locks.hold(1);
				proxy.holdCancels();
				const request = new AbortController();

				const reason = new Error('the client went away');

				const finished = deferred<void>();

				let ranAfterCommit = false;

				const running = app.run(command(request.signal), (scope) =>
					scope.resolve(DATABASE_SESSION_TOKEN).transaction(async (tx) => {
						tx.afterCommit(async () => {
							ranAfterCommit = true;
						});
						await tx.execute(insertAfter(1, 1));
						finished.resolve();
					}),
				);

				const outcome = running.then(
					() => 'committed',
					(error: unknown) => error,
				);

				await locks.waiting();
				request.abort(reason);
				await bounded(proxy.cancelRequested());
				await locks.free(1);
				await bounded(finished.promise);
				proxy.forward();

				assert.equal(await bounded(outcome), reason);
				assert.equal(ranAfterCommit, false);
				await expect(
					app.run((scope) => scope.resolve(DATABASE_SESSION_TOKEN).execute(COUNT)),
				).resolves.toEqual([{ count: 0 }]);
			} finally {
				proxy.forward();
				await app.stop();
				proxy.stop();
			}
		}));

	test('a caught database failure is still reported when the request aborts afterwards', () =>
		withLocks(async (database) => {
			const app = application(database.url);

			await app.start();

			try {
				const request = new AbortController();

				const reason = new Error('the client went away');

				let reported: unknown;

				await app
					.run(command(request.signal), async (scope) => {
						reported = await rejected(
							scope.resolve(DATABASE_SESSION_TOKEN).transaction(async (tx) => {
								await tx.execute({ text: 'SELECT 1 / 0', params: [] }).catch(() => {});
								request.abort(reason);
							}),
						);
					})
					.catch(() => {});

				assert.ok(reported instanceof PersistenceError, String(reported));
			} finally {
				await app.stop();
			}
		}));

	for (const mode of ['statement', 'transaction'] as const) {
		test(`a post-commit ${mode} is left to finish when the observers' deadline passes`, () =>
			withLocks(async (database, locks) => {
				const proxy = cancelProxy(database.url);

				const app = application(proxy.url, 200);

				await app.start();

				try {
					await locks.hold(1);
					const expired = deferred<void>();

					const running = app.run((scope) => {
						const db = scope.resolve(DATABASE_SESSION_TOKEN);

						return db.transaction(async (tx) => {
							await tx.execute(insert(1));
							tx.afterCommit(async () => {
								scope.context.signal.addEventListener('abort', () => expired.resolve());
								const late = insertAfter(1, 2);

								await (mode === 'statement'
									? db.execute(late)
									: db.transaction((next) => next.execute(late)));
							});
						});
					});

					const outcome = running.catch(() => {});

					await locks.waiting();
					await bounded(expired.promise);
					await locks.free(1);
					await bounded(outcome);

					await expect(
						app.run((scope) => scope.resolve(DATABASE_SESSION_TOKEN).execute(COUNT)),
					).resolves.toEqual([{ count: 2 }]);
					// The one connection has served since, so a request would have arrived by now.
					assert.equal(proxy.cancels, 0);
				} finally {
					await app.stop();
					proxy.stop();
				}
			}));
	}
});

describe('statement cancellation in the PostgreSQL pool', () => {
	function withPool(
		work: (
			pool: ReturnType<typeof createRawPostgresPool>,
			locks: Locks,
			proxy: CancelProxy,
		) => Promise<void>,
		max = 1,
	) {
		return withLocks(async (database, locks) => {
			const proxy = cancelProxy(database.url);

			const pool = createRawPostgresPool({ url: proxy.url, max });

			try {
				await work(pool, locks, proxy);
			} finally {
				proxy.forward();
				await bounded(Promise.resolve(pool.close()), 'pool close');
				proxy.stop();
			}
		});
	}

	const inTransaction = async <T>(
		pool: ReturnType<typeof createRawPostgresPool>,
		body: Parameters<
			Extract<Awaited<ReturnType<typeof pool.checkout>>, { ok: true }>['value']['begin']
		>[0] extends (tx: infer Tx) => unknown
			? (tx: Tx) => Promise<T>
			: never,
		opening?: { text: string; params: unknown[] },
		cancel?: AbortSignal,
	) => {
		const checkout = await pool.checkout();

		assert.equal(checkout.ok, true);

		try {
			return await checkout.value.begin(
				async (tx) => ({ finish: 'commit' as const, result: await body(tx) }),
				undefined,
				opening,
				cancel,
			);
		} finally {
			await checkout.value.release();
		}
	};

	const BACKEND = { text: 'SELECT pg_backend_pid() AS pid', params: [] };

	const backend = async (pool: ReturnType<typeof createRawPostgresPool>) => {
		const [row] = await pool.execute<{ pid: number }>(BACKEND);

		return row?.pid;
	};

	test('an opening statement sent behind BEGIN is cancelled, BEGIN is not', () =>
		withPool(async (pool, locks, proxy) => {
			// Prepared once on the connection, so it is sent behind BEGIN without a round trip.
			await inTransaction(pool, async () => {}, insertAfter(1, 1));
			await pool.execute({ text: 'TRUNCATE effects', params: [] });
			await locks.hold(1);
			const request = new AbortController();

			const before = await backend(pool);

			const checkout = await pool.checkout();

			assert.equal(checkout.ok, true);
			proxy.holdReplies();
			const terminal = checkout.value.begin(
				async (tx) => {
					await assert.rejects(tx.opened ?? Promise.resolve(), /gone/);

					return { finish: 'rollback', result: null };
				},
				undefined,
				insertAfter(1, 1),
				request.signal,
			);

			await locks.waiting();
			request.abort(new Error('gone'));
			// A request sent now could cancel BEGIN and leave the statement outside a transaction.
			// Bun holds it until BEGIN has answered.
			assert.equal(proxy.cancels, 0);
			proxy.deliver();
			await locks.idle();
			await bounded(terminal);
			await checkout.value.release();
			// The driver dropped the statement; the server never answered the request.
			assert.notEqual(await backend(pool), before);
		}));

	/**
	 * `run` sends a statement that waits for advisory lock 1 and finishes although its request has
	 * aborted: the cancel request has not reached the server, and may still do so.
	 */
	for (const mode of ['statement', 'transaction', 'savepoint', 'opening'] as const) {
		test(`a ${mode} that outlives its cancel request never gives its connection to anyone else`, () =>
			withPool(async (pool, locks, proxy) => {
				const before = await backend(pool);

				await locks.hold(1);
				proxy.holdCancels();
				const request = new AbortController();

				const finished = deferred<void>();

				const wait = insertAfter(1, 1);

				const afterwards = async (statement: Promise<unknown>) => {
					await statement;
					finished.resolve();
				};

				const running: Promise<unknown> =
					mode === 'statement'
						? afterwards(pool.execute(wait, { cancel: request.signal }))
						: inTransaction(
								pool,
								async (tx) => {
									if (mode === 'transaction') {
										await afterwards(tx.execute(wait, request.signal));
									} else if (mode === 'savepoint') {
										await tx.savepoint(async (child) => {
											await afterwards(child.execute(wait, request.signal));

											return { finish: 'commit', result: null };
										});
									} else {
										await afterwards(tx.opened ?? Promise.reject(new Error('not opened')));
									}
								},
								mode === 'opening' ? wait : undefined,
								request.signal,
							);

				await locks.waiting();
				request.abort(new Error('gone'));
				await bounded(proxy.cancelRequested());
				await locks.free(1);
				await bounded(finished.promise);
				// Until the request arrives, Bun holds back what follows on the same connection.
				proxy.forward();
				await bounded(running);

				assert.notEqual(await bounded(backend(pool)), before);
			}));
	}

	test('a connection marked by an unanswered cancel request begins no second transaction', () =>
		withPool(async (pool, locks, proxy) => {
			await locks.hold(1);
			proxy.holdCancels();
			const request = new AbortController();

			const checkout = await pool.checkout();

			assert.equal(checkout.ok, true);
			const pin = checkout.value;

			const work = async (tx: Parameters<Parameters<typeof pin.begin>[0]>[0]) => {
				await tx.execute(insertAfter(1, 1), request.signal);

				return { finish: 'commit' as const, result: null };
			};

			const first = pin.begin(work);

			await locks.waiting();
			request.abort(new Error('gone'));
			await bounded(proxy.cancelRequested());
			await locks.free(1);
			// Delivered before ROLLBACK can be sent, or Bun would hold ROLLBACK back for it.
			await Bun.sleep(20);
			proxy.forward();
			assert.equal((await bounded(first)).data, 'rolled-back');

			await assert.rejects(pin.begin(work), /no longer available/);
			await pin.release();
		}));

	test('a cancel request the server answered leaves the connection in the pool', () =>
		withPool(async (pool, locks) => {
			const before = await backend(pool);

			await locks.hold(1);
			const request = new AbortController();

			const outcome = rejected(pool.execute(insertAfter(1, 1), { cancel: request.signal }));

			await locks.waiting();
			request.abort(new Error('gone'));
			await bounded(outcome);

			assert.equal(await backend(pool), before);
		}));

	test(
		'discarded connections give their capacity back',
		() =>
			withPool(async (pool, locks, proxy) => {
				const pids = new Set<number | undefined>();

				for (let index = 0; index < 20; index++) {
					await locks.hold(1);
					proxy.holdCancels();
					const request = new AbortController();

					const running = pool.execute<{ pid: number }>(
						{ text: 'SELECT pg_backend_pid() AS pid FROM pg_advisory_xact_lock($1)', params: [1] },
						{ cancel: request.signal },
					);

					await locks.waiting();
					request.abort(new Error('gone'));
					await locks.free(1);
					const [row] = await bounded(running, `discard ${index}`);

					pids.add(row?.pid);
					proxy.forward();
				}

				assert.equal(pids.size, 20);
				assert.equal(pool.metrics?.snapshot().inflight, 0);
				await bounded(Promise.all([backend(pool), backend(pool)]));
			}, 2),
		60_000,
	);

	test('aborting after a statement settled sends no cancel request', () =>
		withPool(async (pool, _locks, proxy) => {
			const request = new AbortController();

			await pool.execute(insert(1), { cancel: request.signal });
			await inTransaction(pool, (tx) => tx.execute(insert(2), request.signal));
			request.abort();
			await pool.execute(COUNT);

			assert.equal(proxy.cancels, 0);
		}));

	test('an already aborted statement is not sent', () =>
		withPool(async (pool) => {
			const cancel = AbortSignal.abort(new Error('gone'));

			await assert.rejects(pool.execute(insert(1), { cancel }), /gone/);
			await inTransaction(pool, async (tx) => {
				await assert.rejects(tx.execute(insert(2), cancel), /gone/);
			});
			const terminal = await inTransaction(
				pool,
				async (tx) => tx.opened !== undefined,
				insert(3),
				cancel,
			);

			// Not sent behind BEGIN, where nothing would cancel it.
			assert.equal(terminal.stage.kind === 'decided' && terminal.stage.decision.result, false);
			await expect(pool.execute(COUNT)).resolves.toEqual([{ count: 0 }]);
		}));

	test(
		'200 cancellations leave no connection behind',
		() =>
			withPool(async (pool, locks) => {
				await locks.hold(1);

				for (let index = 0; index < 200; index++) {
					const request = new AbortController();

					const running =
						index % 2
							? inTransaction(pool, (tx) => tx.execute(insertAfter(1, index), request.signal))
							: pool.execute(insertAfter(1, index), { cancel: request.signal });

					const outcome = running.then(
						() => {},
						(error: unknown) => assert.match(String(error), /gone/),
					);

					// Half are aborted while running on the server, half before they could be sent.
					if (index % 4 < 2) {
						await locks.waiting();
					}

					request.abort(new Error('gone'));
					await bounded(outcome, `cancellation ${index}`);
				}

				await locks.idle();
				const snapshot = pool.metrics?.snapshot();

				assert.equal(snapshot?.inflight, 0);
				assert.equal(snapshot?.waiting, 0);
				assert.equal(snapshot?.nativeUnsettled, 0);
				// Both connections still serve, at the same time.
				await bounded(Promise.all([pool.execute(COUNT), pool.execute(COUNT)]));
				await expect(pool.execute(COUNT)).resolves.toEqual([{ count: 0 }]);
			}, 2),
		60_000,
	);
});

describe('a connection whose server stops answering', () => {
	for (const waiting of ['statement', 'ROLLBACK', 'COMMIT'] as const) {
		test(`is closed under a waiting ${waiting}, and the pool replaces it`, () =>
			withLocks(async (database, locks) => {
				const proxy = cancelProxy(database.url);

				const replies = new Set<() => void>();

				const pool = createRawPostgresPoolFromNative(createBunSqlPool({ url: proxy.url, max: 1 }), {
					poolTimeout: 60,
					scheduleDeadline(expire, ms) {
						if (ms < 60_000) {
							replies.add(expire);
						}

						return () => replies.delete(expire);
					},
				});

				try {
					await locks.hold(1);
					const request = new AbortController();

					let silent = false;

					const cancelled = async () => {
						const running = rejected(pool.execute(insertAfter(1, 1), { cancel: request.signal }));

						await locks.waiting();
						proxy.holdReplies();
						silent = true;
						request.abort(new Error('gone'));

						return running;
					};

					const outcome =
						waiting === 'statement'
							? cancelled()
							: pool.checkout().then(async (checkout) => {
									assert.ok(checkout.ok);

									const terminal = await checkout.value.begin(async (tx) => {
										await tx.execute(insert(1));
										proxy.holdReplies();
										silent = true;

										return { finish: waiting === 'COMMIT' ? 'commit' : 'rollback', result: null };
									});

									assert.ok((await checkout.value.discard()).ok);

									return terminal;
								});

					await until(async () => silent && replies.size === 1, 'the reply has no limit');
					await pending(outcome);

					for (const expire of replies) {
						expire();
					}

					expect(await bounded<unknown>(outcome)).toMatchObject(
						waiting === 'statement'
							? { code: 'ERR_POSTGRES_CONNECTION_CLOSED' }
							: { data: waiting === 'COMMIT' ? 'unknown' : 'rolled-back' },
					);
					proxy.deliver();
					// The server got the COMMIT; only its answer was lost.
					await until(async () => {
						const [row] = await bounded(pool.execute<{ count: number }>(COUNT));

						return row?.count === (waiting === 'COMMIT' ? 1 : 0);
					}, 'the table holds something else');
					expect(pool.metrics?.snapshot()).toMatchObject({ inflight: 0, waiting: 0 });
				} finally {
					await pool.close();
					proxy.stop();
				}
			}));
	}
});
