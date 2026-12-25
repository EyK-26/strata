import { ForbiddenError } from '@getstrata/core/errors/http';

import type { AbilityChecker } from './abilityChecker';
import type { AuthUser } from './authContext';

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
		requireAbility(user, ability) {
			if (!tokenCan(user, ability)) {
				throw new ForbiddenError(`Missing ability: ${ability}`, undefined, 'token_ability_missing');
			}
		},
	};
}

export { createTokenAbilityChecker, tokenCan };
