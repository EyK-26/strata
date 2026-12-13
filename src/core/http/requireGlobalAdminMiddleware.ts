import { isGlobalAdmin } from '@getstrata/core/auth/accessControl';
import { currentAuthUser } from '@getstrata/core/auth/authContext';
import { ForbiddenError } from '@getstrata/core/errors/http';
import { errorResponse } from '@getstrata/core/http/response';
import { AuthEvents } from '@getstrata/core/security/securityEvents';

import type { Middleware } from './middleware';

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
