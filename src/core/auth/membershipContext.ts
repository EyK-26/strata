import { AsyncLocalStorage } from 'node:async_hooks';

import type { OrganizationMemberRole } from '../contracts/membership';
import { currentTenant } from '../tenant/tenantContext';

import { roleAllows } from './accessControl';
import type { AuthUser } from './authContext';

type MembershipSnapshot = readonly Readonly<{
	organization_id: number;
	role: OrganizationMemberRole;
}>[];

/** The visitor's role in each organization. */
const membershipContext = new AsyncLocalStorage<ReadonlyMap<number, OrganizationMemberRole>>();

function runWithMembershipSnapshot<T>(snapshot: MembershipSnapshot, callback: () => T): T {
	return membershipContext.run(
		new Map(snapshot.map((row) => [row.organization_id, row.role])),
		callback,
	);
}

function currentOrgRole(organizationId: number): OrganizationMemberRole | null {
	return membershipContext.getStore()?.get(organizationId) ?? null;
}

function hasMinimumOrgRole(organizationId: number, minimum: OrganizationMemberRole): boolean {
	return roleAllows(currentOrgRole(organizationId), minimum);
}

/**
 * Whether the user administers the current workspace, as its owner or an admin. Like
 * `requireWorkspaceRole`, it takes a role above member only with MFA and a verified address.
 * The platform administrator flag does not count.
 */
function isWorkspaceAdmin(user: AuthUser | null): boolean {
	const workspace = currentTenant()?.id;

	return (
		workspace !== undefined &&
		user?.mfaEnabled === true &&
		Boolean(user.emailVerifiedAt) &&
		hasMinimumOrgRole(workspace, 'admin')
	);
}

export { currentOrgRole, hasMinimumOrgRole, isWorkspaceAdmin, runWithMembershipSnapshot };
