import type { OpenOutcome } from '../contracts/application';

import {
	DATABASE_POOL_ACQUISITION_BUCKETS_SECONDS,
	DATABASE_POOL_ACQUISITION_OUTCOMES,
} from './acquisitionMetrics';
import type {
	CheckoutOptions,
	DatabaseConnectionOptions,
	DatabasePoolSnapshot,
	Decision,
	DisposeAck,
	RawPin,
	RawPool,
	RawTransaction,
	SqlStatement,
	TransactionCharacteristics,
} from './driverPorts';
import { driverRows, nativeTransaction } from './nativeTransactions';
import { postgresPoolTimeout } from './postgresCodes';
import {
	createBunSqlPool,
	isPostgresRollbackReply,
	poolTimeoutMilliseconds,
	sendBehindBegin,
} from './postgresNative';
import { postgresDialect } from './sqlDialects';

type PostgresNativeRows = readonly unknown[] & { readonly command?: string | null };

type PostgresNativeQuery = PromiseLike<PostgresNativeRows> & { cancel?(): unknown };

interface PostgresNativeExecutable {
	unsafe(text: string, params: unknown[]): PostgresNativeQuery;
}

interface PostgresNativeReserved extends PostgresNativeExecutable {
	release(): void | Promise<void>;
	close(options?: { timeout?: number }): void | Promise<void>;
}

// Keep Bun's handle for queries and commit evidence. Track disposal through the lease.
interface PostgresLease {
	readonly native: PostgresNativeReserved;
	release(): Promise<void>;
	close(options?: { timeout?: number }): Promise<void>;
	/** Set once a cancel request may still be on its way to this connection. */
	tainted: boolean;
	/**
	 * Close the connection unless the returned function is called within `ms`: what waits for its
	 * reply then fails as on a lost connection, and the pool gets the slot back.
	 */
	expectReply(ms: number): () => void;
}

interface PostgresNativePool extends PostgresNativeExecutable {
	reserve(options?: { signal?: AbortSignal }): Promise<PostgresNativeReserved>;
	close(): void | Promise<void>;
}

/** How long PostgreSQL may take to answer the cancellation of a statement. */
const CANCEL_REPLY_MS = 2_000;

/** How long transaction control may take. COMMIT also waits for synchronous replicas. */
const CONTROL_REPLY_MS = 5_000;

const COMMIT_REPLY_MS = 30_000;

type PoolAcquisitionOutcome = (typeof DATABASE_POOL_ACQUISITION_OUTCOMES)[number];

function createPoolObservation() {
	let inflight = 0;

	let waiting = 0;

	let nativeUnsettled = 0;

	const acquisitions = DATABASE_POOL_ACQUISITION_OUTCOMES.map((outcome) => ({
		outcome,
		count: 0,
		sumSeconds: 0,
		buckets: DATABASE_POOL_ACQUISITION_BUCKETS_SECONDS.map(() => 0),
	}));

	return {
		snapshot: (): DatabasePoolSnapshot => ({
			inflight,
			waiting,
			nativeUnsettled,
			acquisitions: acquisitions.map((histogram) => ({
				...histogram,
				buckets: [...histogram.buckets],
			})),
		}),
		acquire() {
			const started = performance.now();

			waiting++;

			return {
				finish(outcome: PoolAcquisitionOutcome) {
					waiting--;
					const elapsed = Math.max(0, performance.now() - started) / 1000;

					for (const histogram of acquisitions) {
						if (histogram.outcome === outcome) {
							histogram.count++;
							histogram.sumSeconds += elapsed;
							for (const [
								index,
								threshold,
							] of DATABASE_POOL_ACQUISITION_BUCKETS_SECONDS.entries()) {
								if (elapsed <= threshold) {
									histogram.buckets[index] = (histogram.buckets[index] ?? 0) + 1;
								}
							}
						}
					}
				},
			};
		},
		nativeStarted() {
			nativeUnsettled++;
		},
		nativeSettled() {
			nativeUnsettled--;
		},
		lease() {
			inflight++;
			let released = false;

			return () => {
				if (!released) {
					released = true;
					inflight--;
				}
			};
		},
	};
}

/** The server cancelled the statement, or the driver dropped it before the server could run it. */
function stoppedByCancel(error: unknown): boolean {
	return (
		isCancelledReply(error) ||
		(Error.isError(error) && 'code' in error && error.code === 'ERR_POSTGRES_QUERY_CANCELLED')
	);
}

function isCancelledReply(error: unknown): boolean {
	return Error.isError(error) && 'errno' in error && error.errno === '57014';
}

/**
 * The rows of a sent query, cancelled on the server if `signal` aborts first, which then rejects
 * with the signal's reason. Unless the server answered the cancellation, the request may still be
 * on its way, and Bun holds the connection's next statement back only for a few seconds: the
 * connection is marked as one that must not serve anyone else. Without any answer it is closed.
 */
async function cancelledOnAbort(
	query: PostgresNativeQuery,
	signal: AbortSignal,
	lease: PostgresLease,
): Promise<PostgresNativeRows> {
	let requested = false;

	let answered = false;

	let replied: (() => void) | undefined;

	const cancel = () => {
		requested = true;
		query.cancel?.();
		replied = lease.expectReply(CANCEL_REPLY_MS);
	};

	signal.addEventListener('abort', cancel, { once: true });

	try {
		return await query;
	} catch (error) {
		if (!requested) {
			throw error;
		}

		answered = isCancelledReply(error);

		if (stoppedByCancel(error)) {
			throw signal.reason;
		}

		throw error;
	} finally {
		signal.removeEventListener('abort', cancel);
		replied?.();

		if (requested && !answered) {
			lease.tainted = true;
		}
	}
}

function send(
	lease: PostgresLease,
	statement: SqlStatement,
	cancel: AbortSignal | undefined,
): PromiseLike<PostgresNativeRows> {
	cancel?.throwIfAborted();
	const query = lease.native.unsafe(statement.text, [...statement.params]);

	return cancel ? cancelledOnAbort(query, cancel, lease) : query;
}

function postgresPin(lease: PostgresLease): RawPin {
	let disposal: Promise<DisposeAck> | undefined;

	let running = false;

	let aborted = false;

	const confirmed = async (sql: string, sent: PromiseLike<PostgresNativeRows>) => {
		const replied = lease.expectReply(sql === 'COMMIT' ? COMMIT_REPLY_MS : CONTROL_REPLY_MS);

		let reply: PostgresNativeRows;

		try {
			reply = await sent;
		} finally {
			replied();
		}

		const expected = sql.startsWith('ROLLBACK')
			? ['ROLLBACK']
			: sql.startsWith('RELEASE')
				? ['RELEASE']
				: sql.startsWith('SAVEPOINT')
					? ['SAVEPOINT']
					: sql === 'COMMIT'
						? ['COMMIT', 'ROLLBACK']
						: ['BEGIN'];

		if (!reply.command || !expected.includes(reply.command)) {
			throw new Error('PostgreSQL transaction control acknowledgement was not confirmed.');
		}

		return { command: reply.command };
	};

	const protocol = nativeTransaction({
		async abort() {
			await lease.close({ timeout: 0 });
			aborted = true;
		},
		execute: async <Row>(statement: SqlStatement, cancel?: AbortSignal) =>
			driverRows<Row>(await send(lease, statement, cancel)),
		commitRolledBack: (error) => isPostgresRollbackReply(lease.native, error),
		control: (sql) => confirmed(sql, lease.native.unsafe(sql, [])),
		beginWith(sql, opening, cancel) {
			// An aborted opening is not sent behind BEGIN; executing it then rejects.
			const sent = cancel?.aborted ? undefined : sendBehindBegin(lease.native, sql, opening);

			return (
				sent && {
					begun: confirmed(sql, sent.begun),
					opened: cancel ? cancelledOnAbort(sent.opened, cancel, lease) : sent.opened,
				}
			);
		},
	});

	function dispose(discard: boolean): Promise<DisposeAck> {
		disposal ??= (async (): Promise<DisposeAck> => {
			if (running || (!discard && protocol.state !== 'idle')) {
				return Object.freeze({
					ok: false,
					error: new Error('PostgreSQL native pin is not safely idle.'),
					ownership: 'retained',
				});
			}

			try {
				if (aborted) {
					return Object.freeze({ ok: true });
				}

				if (discard) {
					await lease.close({ timeout: 0 });
				} else {
					await lease.release();
				}

				return Object.freeze({ ok: true });
			} catch (error) {
				return Object.freeze({ ok: false, error, ownership: 'unknown' as const });
			}
		})();

		return disposal;
	}

	return Object.freeze({
		async begin<R>(
			work: (tx: RawTransaction) => Promise<Decision<R>>,
			options?: TransactionCharacteristics,
			opening?: SqlStatement,
			cancel?: AbortSignal,
		) {
			if (disposal || running || lease.tainted) {
				throw new Error('PostgreSQL pin is no longer available.');
			}

			const uncommitted = async (tx: RawTransaction): Promise<Decision<R>> => {
				const decision = await work(tx);

				// A cancel request still on its way could reach COMMIT, so a marked connection rolls back.
				return lease.tainted && decision?.finish === 'commit'
					? { finish: 'rollback', result: decision.result }
					: decision;
			};

			running = true;
			try {
				return await protocol.begin(uncommitted, options, opening, cancel);
			} finally {
				running = false;
			}
		},
		release: () => dispose(false),
		discard: () => dispose(true),
	});
}

function scheduleDeadline(expire: () => void, ms: number) {
	const timer = setTimeout(expire, ms);

	return () => clearTimeout(timer);
}

function createRawPostgresPoolFromNative(
	pool: PostgresNativePool,
	options: {
		poolTimeout?: number;
		scheduleDeadline?: (expire: () => void, ms: number) => () => void;
	} = {},
): RawPool {
	const timeoutMs = poolTimeoutMilliseconds(options.poolTimeout);

	const schedule = options.scheduleDeadline ?? scheduleDeadline;

	const observation = createPoolObservation();

	let closed = false;

	let closing: Promise<void> | undefined;

	const waiting = new Set<(error: unknown) => void>();

	const pending = new Set<Promise<void>>();

	const cleanupErrors: unknown[] = [];

	function reserve(signal?: AbortSignal): Promise<PostgresLease> {
		if (closed || signal?.aborted) {
			return Promise.reject(closed ? new Error('PostgreSQL pool is closed.') : signal?.reason);
		}

		const acquisition = observation.acquire();

		return new Promise((resolve, reject) => {
			const controller = new AbortController();

			let settled = false;

			let cancelDeadline: () => void;

			const cleanup = () => {
				cancelDeadline();
				signal?.removeEventListener('abort', abort);
				waiting.delete(abandon);
			};

			const abandon = (error: unknown, outcome: 'aborted' | 'timed_out' | 'closed' = 'closed') => {
				// Cleanup detaches every cancellation source before invoking native listeners.
				settled = true;
				cleanup();
				acquisition.finish(outcome);
				reject(error);
				controller.abort(error);
			};

			const abort = () => abandon(signal?.reason, 'aborted');

			waiting.add(abandon);
			signal?.addEventListener('abort', abort, { once: true });
			cancelDeadline = schedule(() => {
				const error = new Error(`PostgreSQL pool acquisition timed out after ${timeoutMs}ms.`);

				abandon(Object.assign(error, { code: postgresPoolTimeout }), 'timed_out');
			}, timeoutMs);

			// A native checkout may ignore cancellation. Keep ownership of its eventual
			// reservation until it is handed to the caller or physically disposed.
			const actual = Promise.resolve().then(async () => {
				controller.signal.throwIfAborted();
				observation.nativeStarted();

				try {
					const native = await pool.reserve({ signal: controller.signal });

					const acknowledge = observation.lease();

					const lease: PostgresLease = {
						native,
						tainted: false,
						async release() {
							// A connection a late cancel request may still reach is closed, not pooled.
							await (lease.tainted ? native.close({ timeout: 0 }) : native.release());
							acknowledge();
						},
						async close(options?: { timeout?: number }) {
							await native.close(options);
							acknowledge();
						},
						expectReply: (ms) =>
							schedule(() => {
								lease.tainted = true;
								// Whoever holds the lease disposes of it, and reports a failure to close.
								void lease.close({ timeout: 0 }).catch(() => {});
							}, ms),
					};

					return lease;
				} finally {
					observation.nativeSettled();
				}
			});

			const settlement = actual
				.then(
					async (lease) => {
						if (settled || closed) {
							if (closed) {
								await lease.close({ timeout: 0 });
							} else {
								await lease.release();
							}

							return;
						}

						settled = true;
						cleanup();
						acquisition.finish('acquired');
						resolve(lease);
					},
					(error: unknown) => {
						if (!settled) {
							settled = true;
							cleanup();
							acquisition.finish('failed');
							reject(error);
						}
					},
				)
				.catch((error: unknown) => {
					cleanupErrors.push(error);
				});

			pending.add(settlement);
			void settlement.then(() => pending.delete(settlement));
		});
	}

	return Object.freeze({
		metrics: Object.freeze({ snapshot: observation.snapshot }),
		dialect: postgresDialect,
		capabilities: Object.freeze({
			transactions: true,
			savepoints: true,
			rowLocks: true,
			postgresRls: true,
			cancellableCheckout: true,
			isolatedDiscard: true,
		}),
		async execute<Row>(
			statement: SqlStatement,
			options: Readonly<{ signal?: AbortSignal; cancel?: AbortSignal }> = {},
		): Promise<readonly Row[]> {
			if (closed) {
				throw new Error('PostgreSQL pool is closed.');
			}

			// Exclusive on purpose, even for one autocommit statement: pipelined on a shared connection, a
			// slow one would delay other requests' behind it, and Bun cannot cancel it on the server.
			const lease = await reserve(options.signal);

			let rows: readonly Row[];

			try {
				rows = driverRows<Row>(await send(lease, statement, options.cancel));
			} catch (error) {
				try {
					await lease.release();
				} catch (releaseError) {
					throw new AggregateError([error, releaseError], 'Query and connection release failed.');
				}

				throw error;
			}

			await lease.release();

			return rows;
		},
		async checkout(checkout: CheckoutOptions = {}): Promise<OpenOutcome<RawPin>> {
			if (closed) {
				return {
					ok: false,
					error: new Error('PostgreSQL pool is closed.'),
					disposition: 'not-acquired',
				};
			}

			try {
				const lease = await reserve(checkout.signal);

				return { ok: true, value: postgresPin(lease) };
			} catch (error) {
				return { ok: false, error, disposition: 'not-acquired' };
			}
		},
		close() {
			if (closing) {
				return closing;
			}

			closed = true;
			closing = Promise.resolve().then(async () => {
				const errors: unknown[] = [];

				try {
					await pool.close();
				} catch (error) {
					errors.push(error);
				}

				await Promise.all([...pending]);
				errors.push(...cleanupErrors);

				if (errors.length > 0) {
					throw errors.length === 1
						? errors[0]
						: new AggregateError(errors, 'PostgreSQL pool cleanup failed.');
				}
			});
			for (const abandon of waiting) {
				abandon(new Error('PostgreSQL pool is closed.'));
			}

			return closing;
		},
	});
}

function createRawPostgresPool(options: DatabaseConnectionOptions): RawPool {
	const poolTimeout = options.poolTimeout;

	poolTimeoutMilliseconds(poolTimeout);

	return createRawPostgresPoolFromNative(createBunSqlPool(options), { poolTimeout });
}

export type { PostgresNativePool, PostgresNativeReserved, PostgresNativeRows };
export { createRawPostgresPool, createRawPostgresPoolFromNative };
