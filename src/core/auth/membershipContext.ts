import type { MembershipLookup, OrganizationMemberRole } from '../contracts/membership';
import { createAsyncContextStore } from '../runtime/asyncContextStore';
import { currentTenant } from '../tenant/tenantContext';

import { resolveUserId, roleAllows } from './accessControl';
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

async function loadMembershipSnapshot(
	lookup: MembershipLookup,
	user: AuthUser | null,
): Promise<MembershipSnapshot> {
	if (!user) {
		return Object.freeze([]);
	}

	const rows = await lookup.listForUser(resolveUserId(user));

	return Object.freeze(
		rows.map((row) => Object.freeze({ organization_id: row.organization_id, role: row.role })),
	);
}

function runWithMembershipSnapshot<T>(snapshot: MembershipSnapshot, callback: () => T): T {
	return membershipContext.run(
		{
			organizationIds: snapshot.map((row) => row.organization_id),
			rolesByOrganizationId: new Map(snapshot.map((row) => [row.organization_id, row.role])),
		},
		callback,
	);
}

async function runWithMembershipContext<T>(
	lookup: MembershipLookup,
	user: AuthUser | null,
	callback: () => T | Promise<T>,
): Promise<T> {
	return await runWithMembershipSnapshot(await loadMembershipSnapshot(lookup, user), callback);
}

function currentOrgRole(organizationId: number): OrganizationMemberRole | null {
	return membershipContext.getStore()?.rolesByOrganizationId.get(organizationId) ?? null;
}

function hasOrgMembership(organizationId: number): boolean {
	return currentOrgRole(organizationId) !== null;
}

function currentOrganizationIds(): number[] {
	return [...(membershipContext.getStore()?.organizationIds ?? [])];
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

export type { MembershipContext, MembershipSnapshot };
export {
	currentOrganizationIds,
	currentOrgRole,
	hasMinimumOrgRole,
	hasOrgMembership,
	isWorkspaceAdmin,
	loadMembershipSnapshot,
	membershipContext,
	runWithMembershipContext,
	runWithMembershipSnapshot,
};
