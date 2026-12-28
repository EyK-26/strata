import type { TransactionSession } from '../../src/core/database/session';

/** Enters the scope of one account: with workspaces it is written there alone. */
export async function openAccount(
	db: Pick<TransactionSession, 'execute'>,
	id: number,
): Promise<void> {
	await db.execute({
		text: "SELECT set_config('app.account_identifier', $1, true)",
		params: [String(id)],
	});
}
