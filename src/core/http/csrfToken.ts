import { timingSafeEqual } from 'node:crypto';

import { type EnvRecord, isProductionEnv } from '../runtime/appEnv';
import { appCookieName, requireConfiguredSecret } from '../runtime/appKeyPrefix';
import { browserCookieName, purposeKey } from '../security/purposeKey';

import { receiveBody } from './bodySizeLimitMiddleware';
import { readRequestCookie } from './cookies.ts';
import { currentRequestMeta } from './requestMetaContext';

const CSRF_HEADER = 'x-csrf-token';

/** The `code` of the JSON refusal for a missing or stale token. Clients fetch a new one. */
const CSRF_MISMATCH_CODE = 'csrf_token_mismatch';

const CSRF_TTL_MS = 60 * 60 * 1000;

const CSRF_REFRESH_AGE_MS = 45 * 60 * 1000;

interface CsrfTokenOptions {
	readonly secret: string;
	readonly cookieName: string;
	readonly production: boolean;
}

/** Resolve once from the application's captured environment, never a later request. */
function csrfTokenOptionsFromEnvironment(env: EnvRecord): CsrfTokenOptions {
	return Object.freeze({
		secret: purposeKey(
			requireConfiguredSecret(['SESSION_SECRET', 'CSRF_SECRET'], 'csrf-secret', env),
			'csrf',
		).toString('base64url'),
		cookieName: appCookieName('csrf', env, env.CSRF_COOKIE_NAME),
		production: isProductionEnv(env),
	});
}

function csrfCookieName(options: CsrfTokenOptions): string {
	return browserCookieName(options.cookieName, options.production);
}

function csrfVerifyOptions(options: CsrfTokenOptions) {
	return { secret: options.secret, maxAge: CSRF_TTL_MS };
}

function verifyCsrfTokenValue(token: string, options: CsrfTokenOptions): boolean {
	return Bun.CSRF.verify(token, csrfVerifyOptions(options));
}

function tokensMatch(left: string, right: string): boolean {
	const leftBuffer = Buffer.from(left);

	const rightBuffer = Buffer.from(right);

	if (leftBuffer.length !== rightBuffer.length) {
		return false;
	}

	return timingSafeEqual(leftBuffer, rightBuffer);
}

function createCsrfTokenCookie(options: CsrfTokenOptions): { token: string; cookie: string } {
	const token = Bun.CSRF.generate(options.secret, { expiresIn: CSRF_TTL_MS });

	const secure = options.production ? '; Secure' : '';

	return {
		token,
		cookie: `${csrfCookieName(options)}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(CSRF_TTL_MS / 1000)}${secure}`,
	};
}

function resolveCsrfToken(
	request: Request,
	options: CsrfTokenOptions,
): { token: string; cookie?: string } {
	const cookieValue = readRequestCookie(request, csrfCookieName(options));

	if (
		cookieValue &&
		Bun.CSRF.verify(cookieValue, { secret: options.secret, maxAge: CSRF_REFRESH_AGE_MS })
	) {
		return { token: cookieValue };
	}

	return createCsrfTokenCookie(options);
}

function readSubmittedCsrfToken(request: Request): string | null {
	const headerToken = request.headers.get(CSRF_HEADER)?.trim();

	if (headerToken) {
		return headerToken;
	}

	return null;
}

async function readSubmittedCsrfTokenFromBody(request: Request): Promise<string | null> {
	const headerToken = readSubmittedCsrfToken(request);

	if (headerToken) {
		return headerToken;
	}

	const contentType = request.headers.get('content-type')?.toLowerCase() ?? '';

	if (
		contentType.includes('application/x-www-form-urlencoded') ||
		contentType.includes('multipart/form-data')
	) {
		// The copies share a received body.
		await receiveBody(request);

		const formData = await request.clone().formData();

		const field = formData.get('_token');

		if (typeof field === 'string' && field.trim().length > 0) {
			return field.trim();
		}
	}

	return null;
}

function verifyCsrfToken(
	request: Request,
	submittedToken: string | null,
	options: CsrfTokenOptions,
): boolean {
	if (!submittedToken) {
		return false;
	}

	const cookieValue = readRequestCookie(request, csrfCookieName(options));

	if (!cookieValue) {
		return false;
	}

	if (!tokensMatch(submittedToken, cookieValue)) {
		return false;
	}

	return verifyCsrfTokenValue(submittedToken, options);
}

function resolveCsrfTokenForRequest(request: Request, options: CsrfTokenOptions): string {
	const meta = currentRequestMeta();

	const demanded = meta.request === request ? meta.resolveCsrfToken?.() : undefined;

	const metaToken = demanded ?? (meta.request === request ? meta.csrfToken : undefined);

	if (metaToken && verifyCsrfTokenValue(metaToken, options)) {
		return metaToken;
	}

	return resolveCsrfToken(request, options).token;
}

export type { CsrfTokenOptions };
export {
	CSRF_HEADER,
	CSRF_MISMATCH_CODE,
	createCsrfTokenCookie,
	csrfCookieName,
	csrfTokenOptionsFromEnvironment,
	readSubmittedCsrfTokenFromBody,
	resolveCsrfToken,
	resolveCsrfTokenForRequest,
	verifyCsrfToken,
	verifyCsrfTokenValue,
};
