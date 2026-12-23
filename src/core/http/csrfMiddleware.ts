import { currentAuthUser, currentCredentialSource } from '@getstrata/core/auth/authContext';
import { ForbiddenError } from '@getstrata/core/errors/http';
import { envFlagEnabled } from '@getstrata/core/runtime/appEnv';

import { createCsrfOriginPolicy } from './csrfOriginPolicy';
import {
	CSRF_MISMATCH_CODE,
	csrfCookieName,
	type CsrfTokenOptions,
	csrfTokenOptionsFromEnvironment,
	readSubmittedCsrfTokenFromBody,
	resolveCsrfToken,
	verifyCsrfToken,
} from './csrfToken';
import type { Middleware } from './middleware';
import { currentRequestMeta, runWithRequestMeta } from './requestMetaContext';

const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

interface CsrfOptions {
	/** Explicit public origin for TLS offload; requires matching URL authority and Host. */
	targetOrigin?: string;
	/**
	 * Without `targetOrigin`: the application's public origin, accepted as a source as well as
	 * the request's own origin, so forms work behind TLS offload. It adds no host admission.
	 */
	readonly appOrigin?: string;
	readonly token?: CsrfTokenOptions;
	readonly allowDevelopmentHeaders?: boolean;
	/** Supplied only by an explicit route policy, never inferred from its URL. */
	readonly exempt?: boolean;
}

function appendSetCookie(response: Response, cookie: string): Response {
	const headers = new Headers(response.headers);

	headers.append('set-cookie', cookie);

	return new Response(response.body, {
		status: response.status,
		statusText: response.statusText,
		headers,
	});
}

export function csrfMiddlewareOptionsFromEnvironment(
	env: Readonly<Record<string, string | undefined>>,
): CsrfOptions {
	return Object.freeze({
		token: csrfTokenOptionsFromEnvironment(env),
		allowDevelopmentHeaders: envFlagEnabled(env.AUTH_DEV_HEADERS),
	});
}

function bypassCredentials(production: boolean, allowDevelopmentHeaders: boolean): boolean {
	const source = currentCredentialSource();

	return (
		source === 'bearer' ||
		source === 'basic' ||
		(source === 'guest' && currentAuthUser() !== null && allowDevelopmentHeaders && !production)
	);
}

/** Prepare the demand accessor and its cookie decision together. No token is minted at entry. */
function createCsrfResponsePolicy(options: CsrfOptions) {
	const token = options.token ? Object.freeze({ ...options.token }) : undefined;

	const exempt = options.exempt === true;

	const allowDevelopmentHeaders = options.allowDevelopmentHeaders === true;

	const targetOrigin = options.targetOrigin;

	const policy = targetOrigin === undefined ? undefined : createCsrfOriginPolicy(targetOrigin);

	return (request: Request) => {
		if (exempt) {
			return;
		}

		let resolved: { token: string; cookie?: string } | undefined;

		const demand = () => {
			if (!token) {
				throw new TypeError('Explicit CSRF token configuration is required.');
			}

			policy?.assertHost(request);

			if (!resolved) {
				const issued = resolveCsrfToken(request, token);

				resolved = bypassCredentials(token.production, allowDevelopmentHeaders)
					? { token: issued.token }
					: issued;
			}

			const current = currentRequestMeta();

			if (current.request === request) {
				current.csrfToken = resolved.token;
			}

			return resolved.token;
		};

		return {
			demand,
			cookie(headers: Headers): string | undefined {
				if (!token || !resolved?.cookie) {
					return;
				}

				const replaced = headers
					.getSetCookie()
					.some((cookie) => cookie.startsWith(`${csrfCookieName(token)}=`));

				return replaced ? undefined : resolved.cookie;
			},
		};
	};
}

/** Standalone middleware owns the cookie when no outer response policy does. */
function createCsrfLifecycle(options: CsrfOptions): Middleware {
	const prepare = createCsrfResponsePolicy(options);

	return async (request, next) => {
		const meta = currentRequestMeta();

		if (meta.request === request && meta.resolveCsrfToken) {
			return next();
		}

		const state = prepare(request);

		if (!state) {
			return next();
		}

		const scopedMeta =
			meta.request === request
				? meta
				: {
						ipAddress: null,
						userAgent: request.headers.get('user-agent'),
						errorFormat: meta.errorFormat,
						webErrorView: meta.webErrorView,
						viewsEnabled: meta.viewsEnabled,
						webErrorsProduction: meta.webErrorsProduction,
					};

		const response = await runWithRequestMeta(
			{ ...scopedMeta, request, resolveCsrfToken: state.demand },
			next,
		);

		const cookie = state.cookie(response.headers);

		return cookie ? appendSetCookie(response, cookie) : response;
	};
}

/** Standalone protection includes lifecycle ownership when no outer lifecycle exists. */
function createCsrfMiddleware(options: CsrfOptions): Middleware {
	const tokenOptions = options.token ? Object.freeze({ ...options.token }) : undefined;

	const capturedToken = () => {
		if (!tokenOptions) {
			throw new TypeError('Explicit CSRF token configuration is required.');
		}

		return tokenOptions;
	};

	const lifecycle = createCsrfLifecycle({ ...options, token: tokenOptions });

	const production = tokenOptions?.production ?? true;

	const allowDevelopmentHeaders = options.allowDevelopmentHeaders === true;

	const exempt = options.exempt === true;

	const targetOrigin = options.targetOrigin;

	const policy = targetOrigin === undefined ? undefined : createCsrfOriginPolicy(targetOrigin);

	const appPolicy =
		policy || options.appOrigin === undefined
			? undefined
			: createCsrfOriginPolicy(options.appOrigin);

	const protect: Middleware = async (request, next) => {
		const submitted = await readSubmittedCsrfTokenFromBody(request);

		if (!verifyCsrfToken(request, submitted, capturedToken())) {
			throw new ForbiddenError('Invalid or missing CSRF token.', undefined, CSRF_MISMATCH_CODE);
		}

		const originHeader = request.headers.get('origin');

		let headerOrigin: string | null = null;

		if (!policy && originHeader) {
			try {
				headerOrigin = new URL(originHeader).origin;
			} catch {
				headerOrigin = null;
			}
		}

		if (
			policy
				? !policy.acceptsSourceOrigin(originHeader)
				: (!headerOrigin || headerOrigin !== new URL(request.url).origin) &&
					!appPolicy?.acceptsSourceOrigin(originHeader)
		) {
			throw new ForbiddenError('Cross-site cookie requests are not allowed.');
		}

		return lifecycle(request, next);
	};

	return (request, next) => {
		try {
			policy?.assertHost(request);

			if (exempt || bypassCredentials(production, allowDevelopmentHeaders)) {
				return next();
			}

			// Safe methods still join the CSRF lifecycle, including token demand
			// and host checks. Only body verification needs the asynchronous step.
			if (MUTATING_METHODS.has(request.method.toUpperCase())) {
				return protect(request, next);
			}

			const meta = currentRequestMeta();

			return meta.request === request && meta.resolveCsrfToken ? next() : lifecycle(request, next);
		} catch (error) {
			return Promise.reject(error);
		}
	};
}

export type { CsrfOptions };
export { createCsrfLifecycle, createCsrfMiddleware, createCsrfResponsePolicy };
