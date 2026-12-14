const MEMBER_ABILITIES = Object.freeze([
	'profile:read',
	'auth:tokens:read',
	'auth:tokens:write',
	'auth:tokens:delete',
] as const);

const ADMIN_ABILITIES = Object.freeze([
	...MEMBER_ABILITIES,
	'webhooks:read',
	'webhooks:write',
	'audit:read',
	'audit:export',
] as const);

const defaults = { admin: ADMIN_ABILITIES, member: MEMBER_ABILITIES };

function resolveAbilitiesForRole(
	role: string | null | undefined,
	catalog: { admin: readonly string[]; member: readonly string[] } = defaults,
): string[] {
	return role === 'admin' || role === 'member' ? [...catalog[role]] : [];
}

export { ADMIN_ABILITIES, MEMBER_ABILITIES, resolveAbilitiesForRole };
