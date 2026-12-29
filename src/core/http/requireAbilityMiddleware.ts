import type { AbilityChecker } from '../auth/abilityChecker';
import { currentAuthUser, currentCredentialSource, isTokenCredential } from '../auth/authContext';
import { ForbiddenError } from '../errors/http';

import type { Middleware } from './middleware';

/** `tokensOnly` limits bearer and API tokens and leaves other credentials to the policy. */
function createRequireAbilityMiddleware(
	abilityChecker: AbilityChecker,
	ability: string,
	{ tokensOnly = false } = {},
): Middleware {
	return async (_request, next) => {
		const user = currentAuthUser();

		if (!tokensOnly || isTokenCredential(user, currentCredentialSource())) {
			try {
				abilityChecker.requireAbility(user, ability);
			} catch (error) {
				// The refusal says its message and code alone; details are the application's.
				throw error instanceof ForbiddenError
					? new ForbiddenError(error.message, error.code)
					: error;
			}
		}

		return await next();
	};
}

export { createRequireAbilityMiddleware };
