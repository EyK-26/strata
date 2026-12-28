import { quoteIdentifier } from '../database/querySql';
import type { DatabaseSession, TransactionSession } from '../database/session';

import type { WorkspaceContext } from './workspaceContext';

/** The workspace with that id, unless it is suspended. */
export async function resolveWorkspace(
	selected: DatabaseSession | TransactionSession,
	workspaceId: number,
): Promise<WorkspaceContext | null> {
	const q = quoteIdentifier;

	const rows = await selected.execute<{ id: number; slug: string }>({
		text: `SELECT ${q('id')}, ${q('slug')} FROM ${q('workspaces')} WHERE ${q('id')} = $1 AND ${q('status')} = 'active'`,
		params: [workspaceId],
	});

	const row = rows[0];

	return row ? { id: row.id, slug: row.slug } : null;
}
