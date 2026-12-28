/** Compiled against source and packed public exports; not executed. */
import { DB } from '@getstrata/framework/database';

export async function transactionAcquisitionContract(): Promise<void> {
	const options = { acquisitionSignal: AbortSignal.timeout(1000) };

	const value: number = await DB.transaction(async () => 42, options);

	// @ts-expect-error Signal is explicit, never a numeric pseudo-timeout.
	DB.transaction(async () => {}, { acquisitionSignal: 1000 });
	// @ts-expect-error This is not cancellation of an admitted business transaction.
	DB.transaction(async () => {}, { signal: new AbortController().signal });
	void value;
}
