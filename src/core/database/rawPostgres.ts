import {
	DATABASE_POOL_ACQUISITION_BUCKETS_SECONDS,
	DATABASE_POOL_ACQUISITION_OUTCOMES,
	observeTransactionAcquisition,
} from '@getstrata/core/database/acquisitionMetrics';

import type { OpenOutcome } from '../contracts/application';

import type {
	CheckoutOptions,
	DatabasePoolSnapshot,
	Decision,
	DisposeAck,
	PostgresDatabaseOptions,
	RawPin,
	RawPool,
	RawTransaction,
	SqlStatement,
	TransactionCharacteristics,
} from './driverPorts';
import { driverRows, nativeTransaction } from './nativeTransactions';
import {
	createNativePostgresPool,
	isPostgresConstraintReply,
	poolTimeoutMilliseconds,
	sendBehindBegin,
} from './postgresNative';
import { postgresDialect } from './sqlDialects';

type PostgresNativeRows = readonly unknown[] & { readonly command?: string | null };

interface PostgresNativeExecutable {
	unsafe(text: string, params: unknown[]): PromiseLike<PostgresNativeRows>;
}

interface PostgresNativeReserved extends PostgresNativeExecutable {
	release(): void | Promise<void>;
	close(options?: { timeout?: number }): void | Promise<void>;
}

// Keep Bun's handle for queries and commit evidence. Track disposal through the lease.
interface PostgresLease extends Pick<PostgresNativeReserved, 'release' | 'close'> {
	readonly native: PostgresNativeReserved;
}

interface PostgresNativePool extends PostgresNativeExecutable {
	reserve(options?: { signal?: AbortSignal }): Promise<PostgresNativeReserved>;
	close(): void | Promise<void>;
}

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

function postgresPin(lease: PostgresLease): RawPin {
	let disposal: Promise<DisposeAck> | undefined;

	let running = false;

	let aborted = false;

	const confirmed = async (sql: string, sent: PromiseLike<PostgresNativeRows>) => {
		const reply = await sent;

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
		execute: async <Row>(statement: SqlStatement) =>
			driverRows<Row>(await lease.native.unsafe(statement.text, [...statement.params])),
		commitRolledBack: (error) => isPostgresConstraintReply(lease.native, error),
		control: (sql) => confirmed(sql, lease.native.unsafe(sql, [])),
		beginWith(sql, opening) {
			const sent = sendBehindBegin(lease.native, sql, opening);

			return sent && { begun: confirmed(sql, sent.begun), opened: sent.opened };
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
		) {
			if (disposal || running) {
				throw new Error('PostgreSQL pin is no longer available.');
			}

			running = true;
			try {
				return await protocol.begin(work, options, opening);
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
			cancelDeadline = (options.scheduleDeadline ?? scheduleDeadline)(() => {
				const error = new Error(`PostgreSQL pool acquisition timed out after ${timeoutMs}ms.`);

				error.name = 'DatabasePoolTimeoutError';
				abandon(error, 'timed_out');
			}, timeoutMs);

			// A native checkout may ignore cancellation. Keep ownership of its eventual
			// reservation until it is handed to the caller or physically disposed.
			const actual = Promise.resolve().then(async () => {
				controller.signal.throwIfAborted();
				observation.nativeStarted();

				try {
					const native = await pool.reserve({ signal: controller.signal });

					const acknowledge = observation.lease();

					return {
						native,
						async release() {
							await native.release();
							acknowledge();
						},
						async close(options?: { timeout?: number }) {
							await native.close(options);
							acknowledge();
						},
					};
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
			observableCheckout: true,
			isolatedDiscard: true,
		}),
		async execute<Row>(
			statement: SqlStatement,
			options: Pick<CheckoutOptions, 'signal'> = {},
		): Promise<readonly Row[]> {
			if (closed) {
				throw new Error('PostgreSQL pool is closed.');
			}

			// Exclusive on purpose, even for one autocommit statement: pipelined on a shared connection, a
			// slow one would delay other requests' behind it, and cancelling its backend could hit theirs.
			const lease = await reserve(options.signal);

			let rows: readonly Row[];

			try {
				rows = driverRows<Row>(await lease.native.unsafe(statement.text, [...statement.params]));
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
				const acquire = () => reserve(checkout.signal);

				const lease = await (checkout.metrics
					? observeTransactionAcquisition(checkout.metrics, acquire, checkout.signal)
					: acquire());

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

function createRawPostgresPool(options: PostgresDatabaseOptions): RawPool {
	const poolTimeout = options.poolTimeout;

	poolTimeoutMilliseconds(poolTimeout);

	return createRawPostgresPoolFromNative(createNativePostgresPool(options), { poolTimeout });
}

export type { PostgresNativePool, PostgresNativeReserved, PostgresNativeRows };
export { createRawPostgresPool, createRawPostgresPoolFromNative };
