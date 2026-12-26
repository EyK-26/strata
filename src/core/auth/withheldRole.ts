import type { AuthUser } from './authContext';

/** What a role grants a signed-in user who has not yet done what it takes to use it. */
interface WithheldRole {
	readonly abilities: readonly string[];
	/** What the account lacks, as a refusal says it. */
	readonly missing: string;
}

// A symbol: it stays on copies of the user and is never serialized.
const WITHHELD = Symbol('strata.withheldRole');

/** The members to spread into a user who holds a role above the one in force. */
function withheldRole(abilities: readonly string[], user: AuthUser) {
	const missing = [
		...(user.mfaEnabled ? [] : ['multi-factor authentication']),
		...(user.emailVerifiedAt ? [] : ['a verified email address']),
	].join(' and ');

	return { [WITHHELD]: Object.freeze({ abilities: Object.freeze(abilities), missing }) };
}

/**
 * Why a refused user is told to set up their account: they hold a role they cannot use yet. With
 * `ability`, only when the role has that ability.
 */
function withheldMessage(user: unknown, ability?: string): string | undefined {
	const withheld: WithheldRole | undefined =
		user && typeof user === 'object' ? Reflect.get(user, WITHHELD) : undefined;

	if (!withheld || (ability !== undefined && !withheld.abilities.includes(ability))) {
		return undefined;
	}

	return ability === undefined
		? `Using the rights of your role in this workspace may need ${withheld.missing}.`
		: `Your role in this workspace has the ability ${ability}, which needs ${withheld.missing}.`;
}

export { withheldMessage, withheldRole };
