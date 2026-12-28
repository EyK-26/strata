import type { PersistenceInvocation, SelectedSession } from '#core/contracts/persistence';
import type { WorkspaceResolver } from '#core/workspace/requestWorkspace';
import { resolveWorkspace } from '#core/workspace/resolveWorkspace';
import type { WorkspaceContext } from '#core/workspace/workspaceContext';

type DatabaseWorkspaceResolver = (
	database: SelectedSession,
	id: number,
) => Promise<WorkspaceContext | null>;

/**
 * Turns an application's database workspace resolver into one that execution entry points can call
 * with only a workspace id. With workspaces the invocation is the isolated operations one: the
 * workspace row must be read before any workspace scope exists.
 */
function createPrivilegedWorkspaceResolver(
	invoke: PersistenceInvocation,
	resolve?: DatabaseWorkspaceResolver,
): WorkspaceResolver {
	return (id) =>
		invoke(
			{ kind: 'command', actor: { kind: 'system', policy: 'workspace.resolve' } },
			// A single built-in SELECT has PostgreSQL's implicit statement transaction.
			// A custom resolver may perform several operations and must retain its scope.
			({ database }) =>
				resolve
					? database.transaction((selected) => resolve(selected, id))
					: resolveWorkspace(database, id),
		);
}

export type { DatabaseWorkspaceResolver };
export { createPrivilegedWorkspaceResolver };
