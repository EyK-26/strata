import type { DatabaseSession, TransactionSession } from '../database/session';

import type { ScopedPolicy } from './scopedDatabasePolicy';
import { runWithWorkspace, type WorkspaceContext } from './workspaceContext';

export async function runWithWorkspaceDatabase<T>(
	selected: DatabaseSession | TransactionSession,
	policy: ScopedPolicy,
	workspace: WorkspaceContext,
	callback: (child: TransactionSession) => T | Promise<T>,
): Promise<T> {
	return policy.run(selected, { kind: 'workspace', workspaceId: workspace.id }, (child) =>
		runWithWorkspace(workspace, () => callback(child)),
	);
}
