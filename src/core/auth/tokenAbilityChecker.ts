import { ForbiddenError } from '../errors/http';
import { frameworkText } from '../language/language';

import type { AbilityChecker } from './abilityChecker';
import type { AuthUser } from './authContext';
import { withheldMessage } from './withheldRole';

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
				const withheld = withheldMessage(user, ability);

				if (withheld) {
					throw new ForbiddenError(withheld, undefined, 'ability_withheld');
				}

				throw new ForbiddenError(
					frameworkText('Missing ability: :ability', { ability }),
					undefined,
					'token_ability_missing',
				);
			}
		},
	};
}

export { createTokenAbilityChecker, tokenCan };
