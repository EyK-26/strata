import { currentAuthUser } from '../auth/authContext';
import { hasVerifiedEmail } from '../auth/emailVerification';
import { createIntendedUrlCookieFromRequest } from '../auth/intendedUrlCookie';
import { ForbiddenError } from '../errors/http';

import { requestPrefersJson } from './contentNegotiation';
import type { Middleware } from './middleware';

const UNVERIFIED_MESSAGE = 'Your email address is not verified.';

const UNVERIFIED_CODE = 'email_unverified';

const VERIFY_NOTICE_PATH = '/email/verify';

function createRequireVerifiedMiddleware(
	intendedOptions: import('../auth/intendedUrlCookie').IntendedUrlCookieOptions,
): Middleware {
	return async (request: Request, next: () => Promise<Response>) => {
		const user = currentAuthUser();

		if (user && hasVerifiedEmail(user)) {
			return await next();
		}

		if (requestPrefersJson(request)) {
			throw new ForbiddenError(UNVERIFIED_MESSAGE, UNVERIFIED_CODE);
		}

		const headers = new Headers({ Location: VERIFY_NOTICE_PATH });

		const intended = createIntendedUrlCookieFromRequest(request, intendedOptions);

		if (intended) {
			headers.append('Set-Cookie', intended);
		}

		return new Response(null, { status: 302, headers });
	};
}

export { createRequireVerifiedMiddleware };
