import { AsyncLocalStorage } from 'node:async_hooks';

import { currentWorkspace, type WorkspaceContext } from '../workspace/workspaceContext';

import type { CacheScopeResolver } from './scopedCacheStore';

type ExplicitScope = { readonly scope: string | null };

const explicitCacheScope = new AsyncLocalStorage<ExplicitScope>();

const WORKSPACE_SCOPE = /^workspace:[1-9]\d*$/;

/** The cache partition owned by a workspace. */
function workspaceCacheScope(workspace: Pick<WorkspaceContext, 'id'>): string {
	if (!Number.isSafeInteger(workspace.id) || workspace.id <= 0) {
		throw new TypeError('Workspace cache scope requires a positive integer workspace id.');
	}

	return `workspace:${workspace.id}`;
}

function isWorkspaceCacheScope(scope: unknown): scope is string {
	return typeof scope === 'string' && WORKSPACE_SCOPE.test(scope);
}

/**
 * The active workspace's partition, unless work runs in an explicit scope. Outside any
 * workspace (system jobs, CLI commands, boot) this is null: the application-wide cache.
 */
const resolveWorkspaceCacheScope: CacheScopeResolver = () => {
	const explicit = explicitCacheScope.getStore();

	if (explicit) {
		return explicit.scope;
	}

	const workspace = currentWorkspace();

	return workspace ? workspaceCacheScope(workspace) : null;
};

/**
 * Runs `work` against a known cache partition regardless of ambient workspace context,
 * e.g. a system job invalidating the tags of the workspace whose write enqueued it.
 * Pass null for the application-wide cache.
 */
function runInCacheScope<T>(scope: string | null, work: () => Promise<T>): Promise<T> {
	if (scope !== null && !isWorkspaceCacheScope(scope)) {
		throw new TypeError('Invalid workspace cache scope.');
	}

	return explicitCacheScope.run(Object.freeze({ scope }), work);
}

export { isWorkspaceCacheScope, resolveWorkspaceCacheScope, runInCacheScope, workspaceCacheScope };
