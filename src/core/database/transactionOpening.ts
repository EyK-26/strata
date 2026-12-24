import type { RawPool, SqlStatement } from './driverPorts';
import type { DatabaseSession, TransactionSession } from './session';

interface OpeningRuntime {
	run<T>(
		pool: RawPool,
		work: (tx: TransactionSession) => T | Promise<T>,
		options: undefined,
		opening: SqlStatement,
	): Promise<T>;
}

/**
 * What can send a session's first statement together with its BEGIN. Two maps of values the
 * session already holds: registering one allocates nothing.
 */
const runtimes = new WeakMap<object, () => OpeningRuntime>();

const pools = new WeakMap<object, RawPool>();

export function registerTransactionOpening(
	session: DatabaseSession,
	runtime: () => OpeningRuntime,
	pool: RawPool,
): void {
	runtimes.set(session, runtime);
	pools.set(session, pool);
}

/**
 * Run `work` in a transaction whose first statement is `statement`. It takes effect inside the
 * transaction and fails like a statement the callback executes first.
 */
export function transactionOpenedWith<T>(
	session: DatabaseSession | TransactionSession,
	statement: SqlStatement,
	work: (tx: TransactionSession) => T | Promise<T>,
): Promise<T> {
	const runtime = runtimes.get(session);

	const pool = pools.get(session);

	return runtime && pool
		? runtime().run(pool, work, undefined, statement)
		: session.transaction(async (tx) => {
				await tx.execute(statement);

				return work(tx);
			});
}
