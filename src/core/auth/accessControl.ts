import { ForbiddenError } from '@getstrata/core/errors/http';

import type { OrganizationMemberRole } from '../contracts/membership';

import { type AuthUser, currentAuthUser } from './authContext';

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

function requireAuthenticatedUser(): AuthUser {
	const user = currentAuthUser();

	if (!user) {
		throw new ForbiddenError('Authentication required.');
	}

	return user;
}

function resolveUserId(user: AuthUser | null | undefined): number {
	const id = user?.id;

	if (typeof id !== 'number' && (typeof id !== 'string' || !/^[1-9]\d*$/.test(id))) {
		throw new ForbiddenError('Invalid authenticated user.');
	}

	const userId = typeof id === 'number' ? id : Number(id);

	if (
		!Number.isSafeInteger(userId) ||
		userId <= 0 ||
		(typeof id === 'string' && String(userId) !== id)
	) {
		throw new ForbiddenError('Invalid authenticated user.');
	}

	return userId;
}

export { isGlobalAdmin, requireAuthenticatedUser, resolveUserId, ROLE_RANK, roleAllows };
