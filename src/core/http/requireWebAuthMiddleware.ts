import { runWithAuthUser } from '../auth/authContext';
import type { AuthReader } from '../auth/authReader';
import { createIntendedUrlCookieFromRequest } from '../auth/intendedUrlCookie';
import { UnauthorizedError } from '../errors/http';

import { requestPrefersJson } from './contentNegotiation';
import type { Middleware } from './middleware';
import { loginRedirectLocation } from './safeInternalPath';

/** Sends a guest to sign in, and remembers the page to return to. */
function signInRedirect(
	request: Request,
	intendedOptions?: import('../auth/intendedUrlCookie').IntendedUrlCookieOptions,
): Response {
	const headers = new Headers({ Location: loginRedirectLocation(request) });

	const intended = intendedOptions && createIntendedUrlCookieFromRequest(request, intendedOptions);

	if (intended) {
		headers.append('Set-Cookie', intended);
	}

	return new Response(null, { status: 302, headers });
}

function createRequireWebAuthMiddleware(
	auth: AuthReader,
	intendedOptions: import('../auth/intendedUrlCookie').IntendedUrlCookieOptions,
): Middleware {
	return async (request: Request, next: () => Promise<Response>) => {
		const user = await auth.resolve(request);

		if (user) {
			return await runWithAuthUser(user, () => next());
		}

		if (requestPrefersJson(request)) {
			throw new UnauthorizedError();
		}

		return signInRedirect(request, intendedOptions);
	};
}

export { createRequireWebAuthMiddleware, signInRedirect };
