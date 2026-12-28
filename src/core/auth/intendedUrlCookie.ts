import { defineEnvSchema, resolveEnv } from '../config/envSchema';
import { readRequestCookie } from '../http/cookies';
import { safeInternalRedirectPath, sanitizeInternalPath } from '../http/safeInternalPath';
import { isProductionEnv } from '../runtime/appEnv';
import { appCookieName } from '../runtime/appKeyPrefix';
import { browserCookieName, cookieHeader } from '../security/cookie';

const DEFAULT_INTENDED_URL_TTL_SECONDS = 10 * 60;

/** The typed intended-URL variables the framework reads, with the defaults it applies. */
const intendedUrlEnvSchema = defineEnvSchema({
	INTENDED_URL_TTL_SECONDS: {
		integer: true,
		minimum: 1,
		default: String(DEFAULT_INTENDED_URL_TTL_SECONDS),
	},
});

const SKIP_EXACT_PATHS = new Set([
	'/verify-email',
	'/login',
	'/login/mfa',
	'/register',
	'/logout',
	'/forgot-password',
	'/reset-password',
	'/two-factor-challenge',
	'/confirm-password',
	'/api',
]);

export interface IntendedUrlCookieOptions {
	readonly cookieName: string;
	readonly ttlSeconds: number;
	readonly production: boolean;
}

export function intendedUrlCookieOptionsFromEnvironment(
	env: Readonly<Record<string, string | undefined>>,
): IntendedUrlCookieOptions {
	return Object.freeze({
		cookieName: intendedUrlCookieName(env),
		ttlSeconds: intendedUrlTtlSeconds(env),
		production: isProductionEnv(env),
	});
}

function intendedUrlCookieName(env: Readonly<Record<string, string | undefined>>): string {
	return appCookieName('intended', env, env.INTENDED_URL_COOKIE_NAME);
}

function intendedUrlTtlSeconds(env: Readonly<Record<string, string | undefined>>): number {
	return resolveEnv(intendedUrlEnvSchema, env).INTENDED_URL_TTL_SECONDS;
}

function pathnameOf(path: string): string {
	const pathname = path.split('?')[0] ?? path;

	const trimmed = pathname.replace(/\/+$/, '');

	return trimmed || '/';
}

function isStashableIntendedPath(path: string): boolean {
	if (!path.startsWith('/') || path.startsWith('//')) {
		return false;
	}

	const pathname = pathnameOf(path);

	if (
		SKIP_EXACT_PATHS.has(pathname) ||
		pathname.startsWith('/oauth') ||
		pathname.startsWith('/api/')
	) {
		return false;
	}

	return true;
}

function createIntendedUrlCookie(path: string, options: IntendedUrlCookieOptions): string | null {
	const sanitized = sanitizeInternalPath(path, '');

	if (!sanitized || !isStashableIntendedPath(sanitized)) {
		return null;
	}

	return cookieHeader(options.cookieName, encodeURIComponent(sanitized), {
		maxAge: options.ttlSeconds,
		production: options.production,
	});
}

function createIntendedUrlCookieFromRequest(
	request: Request,
	options: IntendedUrlCookieOptions,
): string | null {
	if (request.method !== 'GET' && request.method !== 'HEAD') {
		return null;
	}

	return createIntendedUrlCookie(safeInternalRedirectPath(request, ''), options);
}

function readIntendedUrl(request: Request, options: IntendedUrlCookieOptions): string | null {
	const cookieValue = readRequestCookie(
		request,
		browserCookieName(options.cookieName, options.production),
	);

	if (!cookieValue) {
		return null;
	}

	const sanitized = sanitizeInternalPath(cookieValue, '');

	return sanitized && isStashableIntendedPath(sanitized) ? sanitized : null;
}

function clearIntendedUrlCookie(options: IntendedUrlCookieOptions): string {
	return cookieHeader(options.cookieName, '', { maxAge: 0, production: options.production });
}

export {
	intendedUrlEnvSchema,
	clearIntendedUrlCookie,
	createIntendedUrlCookie,
	createIntendedUrlCookieFromRequest,
	DEFAULT_INTENDED_URL_TTL_SECONDS,
	intendedUrlCookieName,
	intendedUrlTtlSeconds,
	isStashableIntendedPath,
	readIntendedUrl,
};
