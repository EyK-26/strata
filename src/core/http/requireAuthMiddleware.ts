import { currentAuthUser } from '../auth/authContext';
import { UnauthorizedError } from '../errors/http';

import type { Middleware } from './middleware';

const requireAuthMiddleware: Middleware = async (_request, next) => {
	if (!currentAuthUser()) {
		throw new UnauthorizedError();
	}

	return await next();
};

export { requireAuthMiddleware };
