import { currentAuthUser } from '../auth/authContext';
import { PolicyDeniedError } from '../auth/policy';

import type { Middleware } from './middleware';

/** The decision a route policy needs: an action checked with the user alone. */
interface RoutePolicyDecider {
	allows(resource: string, action: string, user: unknown): Promise<boolean>;
}

function createAuthorizeMiddleware(
	gate: RoutePolicyDecider,
	resource: string,
	action: string,
): Middleware {
	return async (_request, next) => {
		const user = currentAuthUser();

		if (!(await gate.allows(resource, action, user))) {
			throw new PolicyDeniedError(user);
		}

		return await next();
	};
}

export { createAuthorizeMiddleware };
