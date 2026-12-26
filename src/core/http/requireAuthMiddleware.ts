import type { AuthReader } from '../auth/authReader';
import { UnauthorizedError } from '../errors/http';

import type { Middleware } from './middleware';
import { errorResponse } from './response';

function createRequireAuthMiddleware(auth: Pick<AuthReader, 'check'>): Middleware {
	return async (request: Request, next: () => Promise<Response>) => {
		if (!(await auth.check(request))) {
			const error = new UnauthorizedError();

			return errorResponse(error);
		}

		return await next();
	};
}

export { createRequireAuthMiddleware };
