import { AsyncLocalStorage } from 'node:async_hooks';

import type { WorkspaceRole } from '../contracts/membership';
import { currentWorkspace } from '../workspace/workspaceContext';

import { roleAllows } from './accessControl';
import type { AuthUser } from './authContext';

type MembershipSnapshot = readonly Readonly<{
	workspace_id: number;
	role: WorkspaceRole;
}>[];

/** The visitor's role in each workspace. */
const membershipContext = new AsyncLocalStorage<ReadonlyMap<number, WorkspaceRole>>();

function runWithMembershipSnapshot<T>(snapshot: MembershipSnapshot, callback: () => T): T {
	return membershipContext.run(
		new Map(snapshot.map((row) => [row.workspace_id, row.role])),
		callback,
	);
}

function currentWorkspaceRole(workspaceId: number): WorkspaceRole | null {
	return membershipContext.getStore()?.get(workspaceId) ?? null;
}

function hasMinimumWorkspaceRole(workspaceId: number, minimum: WorkspaceRole): boolean {
	return roleAllows(currentWorkspaceRole(workspaceId), minimum);
}

/**
 * Whether the user administers the current workspace, as its owner or an admin. Like
 * `requireWorkspaceRole`, it takes a role above member only with MFA and a verified address.
 * The platform administrator flag does not count.
 */
function isWorkspaceAdmin(user: AuthUser | null): boolean {
	const workspace = currentWorkspace()?.id;

	return (
		workspace !== undefined &&
		user?.mfaEnabled === true &&
		Boolean(user.emailVerifiedAt) &&
		hasMinimumWorkspaceRole(workspace, 'admin')
	);
}

export {
	currentWorkspaceRole,
	hasMinimumWorkspaceRole,
	isWorkspaceAdmin,
	runWithMembershipSnapshot,
};
