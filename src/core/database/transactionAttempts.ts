import { canRetryPostgresFailure, classifyPostgresFailure } from './errors';

/**
 * Whether PostgreSQL aborted the transaction to resolve a conflict with another one and it is
 * certain that nothing was committed, so the same work can run again.
 */
function isTransactionConflict(error: unknown): boolean {
	const kind = classifyPostgresFailure(error)?.kind;

	return (kind === 'serialization' || kind === 'deadlock') && canRetryPostgresFailure(error);
}

/** Runs a whole transaction again after a conflict, then throws the last error as it is. */
async function runTransactionAttempts<T>(run: () => Promise<T>, attempts: number): Promise<T> {
	if (!Number.isSafeInteger(attempts) || attempts < 1) {
		throw new TypeError('Transaction attempts must be a positive integer.');
	}

	for (let attempt = 1; ; attempt++) {
		try {
			return await run();
		} catch (error) {
			if (attempt >= attempts || !isTransactionConflict(error)) {
				throw error;
			}
		}

		// Random, so that the transactions that conflicted do not meet again in step.
		await Bun.sleep(5 + Math.random() * 45);
	}
}

export { isTransactionConflict, runTransactionAttempts };
