/** Checked against source and packed packages; never executed. */
import type { Database, TransactionSession } from '@getstrata/framework/database';

export async function queryContract(database: Database): Promise<void> {
	const statement = { text: 'SELECT 1 AS value WHERE 1 = ?', params: [1] };

	const rows: readonly { value: number }[] = await database.execute<{ value: number }>(statement);

	const value: number | undefined = rows[0]?.value;

	void value;
	// @ts-expect-error Typed SQL results remain readonly.
	const mutableRows: Array<{ value: number }> = rows;

	void mutableRows;
	// @ts-expect-error SQL results retain their declared row shape.
	rows[0]?.missing;
	// @ts-expect-error Selected sessions are never callable/tagged SQL proxies.
	database`SELECT 1 AS value`;
	// @ts-expect-error Selected sessions expose no unsafe/global routing facade.
	database.unsafe('SELECT 1 AS value');
	// @ts-expect-error SQL execution requires an explicit statement object.
	database.execute('SELECT 1 AS value');
	// @ts-expect-error Parameter binding is explicit, including the empty array.
	database.execute({ text: 'SELECT 1 AS value' });
}

export function commitContract(database: Database, transaction: TransactionSession): void {
	const register = (): void => transaction.afterCommit(() => {});

	void register;
	transaction.afterCommit(async () => {});
	// @ts-expect-error Commit callbacks must not require arguments.
	transaction.afterCommit((request: Request) => {
		void request;
	});
	// @ts-expect-error Commit callbacks return void, not a deferred response.
	transaction.afterCommit(() => new Response());
	// @ts-expect-error The root execution session cannot register a transaction callback.
	database.afterCommit(() => {});
}
