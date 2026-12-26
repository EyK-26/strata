import { isGlobalAdmin } from '../auth/accessControl';
import { currentAuthUser } from '../auth/authContext';
import { ForbiddenError } from '../errors/http';
import { AuthEvents } from '../security/securityEvents';

import type { Middleware } from './middleware';
import { errorResponse } from './response';

function createRequireGlobalAdminMiddleware(events = new AuthEvents()): Middleware {
	return async (_request: Request, next: () => Promise<Response>) => {
		const user = currentAuthUser();

		if (!isGlobalAdmin(user)) {
			events.record('privilege-escalation', 'denied');
			const error = new ForbiddenError('Platform admin access required.');

			return errorResponse(error);
		}

		return await next();
	};
}

export { createRequireGlobalAdminMiddleware };
