import { ForbiddenError } from '../errors/http';

import type { AbilityChecker } from './abilityChecker';
import type { AuthUser } from './authContext';

/** What a role grants a signed-in user who has not yet done what it takes to use it. */
interface WithheldAbilities {
	readonly abilities: readonly string[];
	/** What the account lacks, as the refusal says it. */
	readonly missing: string;
}

// A symbol: it stays on copies of the user and is never serialized.
const WITHHELD = Symbol('strata.withheldAbilities');

type Principal = AuthUser & { readonly [WITHHELD]?: WithheldAbilities };

/** The members to spread into a user from whom a role's abilities are withheld. */
function withheldAbilities(abilities: readonly string[], user: AuthUser) {
	const missing = [
		...(user.mfaEnabled ? [] : ['multi-factor authentication']),
		...(user.emailVerifiedAt ? [] : ['a verified email address']),
	].join(' and ');

	return { [WITHHELD]: Object.freeze({ abilities: Object.freeze(abilities), missing }) };
}

function tokenCan(user: AuthUser | null, ability: string): boolean {
	if (!user || typeof ability !== 'string' || !ability.trim()) {
		return false;
	}

	const abilities = user.abilities ?? [];

	if (!Array.isArray(abilities) || abilities.some((entry) => typeof entry !== 'string' || !entry)) {
		return false;
	}

	return abilities.includes('*') || abilities.includes(ability);
}

function createTokenAbilityChecker(): AbilityChecker {
	return {
		tokenCan,
		requireAbility(user: Principal | null, ability) {
			if (!tokenCan(user, ability)) {
				const withheld = user?.[WITHHELD];

				if (withheld?.abilities.includes(ability)) {
					throw new ForbiddenError(
						`Your role in this workspace has the ability ${ability}, which needs ${withheld.missing}.`,
						undefined,
						'ability_withheld',
					);
				}

				throw new ForbiddenError(`Missing ability: ${ability}`, undefined, 'token_ability_missing');
			}
		},
	};
}

export { createTokenAbilityChecker, tokenCan, withheldAbilities };
