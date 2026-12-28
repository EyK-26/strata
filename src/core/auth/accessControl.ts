import type { WorkspaceRole } from '../contracts/membership';

import type { AuthUser } from './authContext';

const ROLE_RANK: Readonly<Record<WorkspaceRole, number>> = Object.freeze({
	member: 1,
	admin: 2,
	owner: 3,
});

function isGlobalAdmin(user: AuthUser | null): boolean {
	return user?.role === 'admin';
}

function roleAllows(role: WorkspaceRole | null | undefined, minimum: WorkspaceRole): boolean {
	if (!role) {
		return false;
	}

	return ROLE_RANK[role] >= ROLE_RANK[minimum];
}

export { isGlobalAdmin, ROLE_RANK, roleAllows };
