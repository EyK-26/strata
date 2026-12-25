import {
	currentAuthUser,
	currentCredentialSource,
	isTokenCredential,
} from '@getstrata/core/auth/authContext';
import { ForbiddenError, HttpError } from '@getstrata/core/errors/http';
import { errorResponse } from '@getstrata/core/http/response';

import type { AbilityChecker } from '../auth/abilityChecker';

import { requestPrefersJson } from './contentNegotiation';
import type { Middleware } from './middleware';

function createRequireAbilityMiddleware(abilityChecker: AbilityChecker, viewsEnabled = false) {
	/** `tokensOnly` limits bearer and API tokens and leaves other credentials to the policy. */
	return (ability: string, { tokensOnly = false } = {}): Middleware => {
		return async (request: Request, next: () => Promise<Response>) => {
			const user = currentAuthUser();

			if (tokensOnly && !isTokenCredential(user, currentCredentialSource())) {
				return await next();
			}

			try {
				abilityChecker.requireAbility(user, ability);
			} catch (error) {
				if (error instanceof ForbiddenError) {
					if (viewsEnabled && !requestPrefersJson(request)) {
						throw error;
					}

					// Admission denials retain their message and code alone as public contract.
					return errorResponse(new HttpError(error.status, error.message, undefined, error.code));
				}

				throw error;
			}

			return await next();
		};
	};
}

export { createRequireAbilityMiddleware };
