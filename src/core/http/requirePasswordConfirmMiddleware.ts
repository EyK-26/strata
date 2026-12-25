import { resolveUserId } from '@getstrata/core/auth/accessControl';
import { currentAuthUser } from '@getstrata/core/auth/authContext';
import {
	hasFreshPasswordConfirmation,
	type PasswordConfirmReadOptions,
} from '@getstrata/core/auth/passwordConfirmCookie';
import { HttpError, UnauthorizedError } from '@getstrata/core/errors/http';
import { errorResponse } from '@getstrata/core/http/response';

import { requestPrefersJson } from './contentNegotiation';
import { sourcePage } from './formState';
import type { Middleware } from './middleware';
import { currentRequestMeta } from './requestMetaContext';
import { sanitizeInternalPath } from './safeInternalPath';

const PASSWORD_CONFIRM_MESSAGE = 'Password confirmation required.';

const PASSWORD_CONFIRM_PATH = '/confirm-password';

function createRequirePasswordConfirmMiddleware(options: PasswordConfirmReadOptions): Middleware {
	return async (request: Request, next: () => Promise<Response>) => {
		const user = currentAuthUser();

		const json = currentRequestMeta().errorFormat === 'json' || requestPrefersJson(request);

		if (!user) {
			if (json) {
				return errorResponse(new UnauthorizedError('Authentication required.'));
			}

			return Response.redirect('/login', 302);
		}

		const userId = resolveUserId(user);

		if (hasFreshPasswordConfirmation(request, userId, user.authVersion, options)) {
			return await next();
		}

		if (json) {
			return errorResponse(new HttpError(423, PASSWORD_CONFIRM_MESSAGE));
		}

		const url = new URL(request.url);

		const fallbackPath = sanitizeInternalPath(options.fallbackPath ?? '/');

		// A form post cannot be replayed: confirm, then return to the page it came from.
		const intended =
			request.method === 'GET'
				? `${url.pathname}${url.search}`
				: (sourcePage(request) ?? fallbackPath);

		const redirect = sanitizeInternalPath(intended, fallbackPath);

		return Response.redirect(
			`${PASSWORD_CONFIRM_PATH}?redirect=${encodeURIComponent(redirect)}`,
			302,
		);
	};
}

export { createRequirePasswordConfirmMiddleware, PASSWORD_CONFIRM_MESSAGE, PASSWORD_CONFIRM_PATH };
