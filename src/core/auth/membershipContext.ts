import type { OrganizationMemberRole } from '../contracts/membership';
import { createAsyncContextStore } from '../runtime/asyncContextStore';
import { currentTenant } from '../tenant/tenantContext';

import { roleAllows } from './accessControl';
import type { AuthUser } from './authContext';

type MembershipSnapshot = readonly Readonly<{
	organization_id: number;
	role: OrganizationMemberRole;
}>[];

type MembershipContext = {
	organizationIds: number[];
	rolesByOrganizationId: Map<number, OrganizationMemberRole>;
};

const membershipContext = createAsyncContextStore<MembershipContext>(
	'@getstrata/membershipContext',
);

function runWithMembershipSnapshot<T>(snapshot: MembershipSnapshot, callback: () => T): T {
	return membershipContext.run(
		{
			organizationIds: snapshot.map((row) => row.organization_id),
			rolesByOrganizationId: new Map(snapshot.map((row) => [row.organization_id, row.role])),
		},
		callback,
	);
}

function currentOrganizationIds(): number[] {
	return [...(membershipContext.getStore()?.organizationIds ?? [])];
}

function currentOrgRole(organizationId: number): OrganizationMemberRole | null {
	return membershipContext.getStore()?.rolesByOrganizationId.get(organizationId) ?? null;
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

export {
	currentOrganizationIds,
	currentOrgRole,
	hasMinimumOrgRole,
	isWorkspaceAdmin,
	runWithMembershipSnapshot,
};
