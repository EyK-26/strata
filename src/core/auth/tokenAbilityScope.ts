/** Resolves the abilities an account's current role grants. */
type RoleAbilityResolver = (role: string) => readonly string[];

/** Only recognized roles may select a grant list from the supplied catalog. */
function catalogAbilities(
	role: string | null | undefined,
	catalog: { admin: readonly string[]; member: readonly string[] },
): string[] {
	return role === 'admin' || role === 'member' ? [...catalog[role]] : [];
}

const WILDCARD = '*';

/**
 * Narrows abilities claimed by a stateless credential to those the account's current
 * role still grants. A claim can only restrict, never widen, the role's grants, so a
 * token minted before a demotion cannot keep privileges the account has lost.
 */
function scopeTokenAbilities(claimed: readonly string[], granted: readonly string[]): string[] {
	if (granted.includes(WILDCARD)) {
		return [...claimed];
	}

	if (claimed.includes(WILDCARD)) {
		return [...granted];
	}

	const allowed = new Set(granted);

	return claimed.filter((ability) => allowed.has(ability));
}

export type { RoleAbilityResolver };
export { catalogAbilities, scopeTokenAbilities };
