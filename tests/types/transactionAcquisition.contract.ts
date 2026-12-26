/** Compiled against source and packed public exports; not executed. */
import type { DatabaseSession, TransactionOptions } from '#core/database/session';

export async function transactionAcquisitionContract(database: DatabaseSession): Promise<void> {
	const options: TransactionOptions = { acquisitionSignal: AbortSignal.timeout(1000) };

	const value: number = await database.transaction(async () => 42, options);

	// @ts-expect-error Signal is explicit, never a numeric pseudo-timeout.
	database.transaction(async () => {}, { acquisitionSignal: 1000 });
	// @ts-expect-error This is not cancellation of an admitted business transaction.
	database.transaction(async () => {}, { signal: new AbortController().signal });
	void value;
}
