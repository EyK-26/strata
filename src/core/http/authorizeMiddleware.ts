import { currentAuthUser } from '../auth/authContext';
import type { AuthReader } from '../auth/authReader';
import { PolicyDeniedError } from '../auth/policy';
import { policyRefusal } from '../errors/http';

import type { Middleware } from './middleware';
import { negotiatedErrorResponse } from './response';

/** The decision a route policy needs: an action checked with the user alone. */
interface RoutePolicyDecider {
	allows(resource: string, action: string, user: unknown): Promise<boolean>;
}

function createAuthorizeMiddleware(
	gate: RoutePolicyDecider,
	auth: Pick<AuthReader, 'resolve'>,
	resource: string,
	action: string,
): Middleware {
	return async (request: Request, next: () => Promise<Response>) => {
		const user = currentAuthUser() ?? (await auth.resolve(request));

		if (!(await gate.allows(resource, action, user))) {
			const error = policyRefusal(new PolicyDeniedError(user));

			return negotiatedErrorResponse(error, request);
		}

		return await next();
	};
}

export { createAuthorizeMiddleware };
