import type { AuthReader } from '../auth/authReader';
import { UnauthorizedError } from '../errors/http';

import type { Middleware } from './middleware';
import { negotiatedErrorResponse } from './response';

function createRequireAuthMiddleware(auth: Pick<AuthReader, 'resolve'>): Middleware {
	return async (request: Request, next: () => Promise<Response>) => {
		if (!(await auth.resolve(request))) {
			const error = new UnauthorizedError();

			return negotiatedErrorResponse(error, request);
		}

		return await next();
	};
}

export { createRequireAuthMiddleware };
