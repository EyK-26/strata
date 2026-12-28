/** The two scopes that together let a workspace add an account, or change one that it manages. */
import type { SelectedSession } from '#core/contracts/persistence';

/** Runs `work` with a setting of the transaction, which has its previous value afterwards. */
async function withSetting<T>(
	db: SelectedSession,
	name: 'app.workspace_id' | 'app.account_identifier',
	value: number | string,
	work: () => Promise<T>,
): Promise<T> {
	// Sent first, so the statements of `work` follow it on the connection, the first one in the same
	// flight. A failure ends the transaction, and the setting with it: both are awaited to their end,
	// so that no statement of `work` runs after that.
	const both = [
		db.execute<{ previous: string | null }>({
			text: 'SELECT current_setting($1, true) AS previous, set_config($1, $2, true)',
			params: [name, String(value)],
		}),
		work(),
	] as const;

	await Promise.allSettled(both);
	const [[setting], result] = await Promise.all(both);

	await db.execute({
		text: 'SELECT set_config($1, $2, true)',
		params: [name, setting?.previous ?? ''],
	});

	return result;
}

/** Runs `work` where the transaction also names this account, by its id or its address. */
export const inAccountScope = <T>(
	db: SelectedSession,
	identifier: number | string,
	work: () => Promise<T>,
): Promise<T> => withSetting(db, 'app.account_identifier', identifier, work);

/** Runs `work` where the transaction also names this workspace. */
export const inWorkspaceScope = <T>(
	db: SelectedSession,
	workspaceId: number,
	work: () => Promise<T>,
): Promise<T> => withSetting(db, 'app.workspace_id', workspaceId, work);
