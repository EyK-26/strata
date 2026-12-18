import { currentAuthUser } from '@getstrata/core/auth/authContext';
import { ForbiddenError } from '@getstrata/core/errors/http';
import { errorResponse } from '@getstrata/core/http/response';

import type { AuthReader } from '../auth/authReader';

import type { Middleware } from './middleware';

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
			const error = new ForbiddenError();

			return errorResponse(error);
		}

		return await next();
	};
}

export type { RoutePolicyDecider };
export { createAuthorizeMiddleware };
