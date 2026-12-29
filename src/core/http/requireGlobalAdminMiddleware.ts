import { isGlobalAdmin } from '../auth/accessControl';
import { currentAuthUser } from '../auth/authContext';
import { ForbiddenError } from '../errors/http';
import { AuthEvents } from '../security/securityEvents';

import type { Middleware } from './middleware';

function createRequireGlobalAdminMiddleware(events = new AuthEvents()): Middleware {
	return async (_request, next) => {
		if (!isGlobalAdmin(currentAuthUser())) {
			events.record('privilege-escalation', 'denied');
			throw new ForbiddenError('Platform admin access required.');
		}

		return await next();
	};
}

export { createRequireGlobalAdminMiddleware };
