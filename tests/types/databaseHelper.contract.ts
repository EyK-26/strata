/** Compiled by check; intentionally not executed. */
import type { Database, TransactionSession } from '../../packages/strata-framework/src/database';
import type { DatabaseSession } from '../../src/core/database/session';

async function rename(database: Database, name: string): Promise<void> {
	await database.execute({ text: 'UPDATE projects SET name = $1', params: [name] });
	await database.transaction((transaction) => rename(transaction, name));
}

export async function databaseHelperContracts(
	session: DatabaseSession,
	transaction: TransactionSession,
): Promise<void> {
	await rename(session, 'Roof');
	await rename(transaction, 'Roof');
	// @ts-expect-error A helper takes a database, not anything that runs.
	await rename({ execute: async () => [] }, 'Roof');
}
