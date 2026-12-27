import type { OrganizationMemberRole } from '../contracts/membership';

import type { AuthUser } from './authContext';

const ROLE_RANK: Readonly<Record<OrganizationMemberRole, number>> = Object.freeze({
	member: 1,
	admin: 2,
	owner: 3,
});

function isGlobalAdmin(user: AuthUser | null): boolean {
	return user?.role === 'admin';
}

function roleAllows(
	role: OrganizationMemberRole | null | undefined,
	minimum: OrganizationMemberRole,
): boolean {
	if (!role) {
		return false;
	}

	return ROLE_RANK[role] >= ROLE_RANK[minimum];
}

export { isGlobalAdmin, ROLE_RANK, roleAllows };
