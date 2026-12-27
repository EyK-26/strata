/**
 * CSRF protection around one handler, composed from the parts a kernel route composes: the
 * refusals of the check, and the response middleware that owns the token and its cookie.
 */
import { currentAuthUser, currentCredentialSource } from '#core/auth/authContext';
import {
	createCsrfCheck,
	createCsrfResponsePolicy,
	type CsrfOptions,
} from '#core/http/csrfProtection';
import { csrfTokenOptionsFromEnvironment } from '#core/http/csrfToken';
import type { Middleware } from '#core/http/middleware';
import { createSecurityHeadersMiddleware } from '#core/http/securityHeadersMiddleware';
import { envFlagEnabled } from '#core/runtime/appEnv';

export function csrfOptionsFromEnvironment(
	env: Readonly<Record<string, string | undefined>>,
): CsrfOptions {
	return Object.freeze({
		token: csrfTokenOptionsFromEnvironment(env),
		allowDevelopmentHeaders: envFlagEnabled(env.AUTH_DEV_HEADERS),
	});
}

/** The response half alone: the token on demand and its cookie, without any refusal. */
export function csrfResponses(options: CsrfOptions): Middleware {
	return createSecurityHeadersMiddleware({}, undefined, {
		csrf: createCsrfResponsePolicy(options),
	});
}

export function csrfProtection(options: CsrfOptions): Middleware {
	const respond = csrfResponses(options);

	const check = createCsrfCheck(options);

	return async (request, next) => {
		await check(request, {
			user: currentAuthUser(),
			credentialSource: currentCredentialSource(),
		});

		return respond(request, next);
	};
}
