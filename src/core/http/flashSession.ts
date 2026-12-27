import { createHmac, timingSafeEqual } from 'node:crypto';

import { visitorText } from '../language/language';
import { isProductionEnv } from '../runtime/appEnv';
import { appCookieName, requireConfiguredSecret } from '../runtime/appKeyPrefix';
import { browserCookieName, purposeKey } from '../security/purposeKey';

import { readRequestCookie } from './cookies';

const FLASH_TTL_MS = 60 * 1000;

/** Browsers keep no larger cookie, name, value and attributes together. */
const MAX_COOKIE_BYTES = 4096;

export interface FlashSessionOptions {
	readonly cookieName: string;
	readonly secret: string;
	readonly production: boolean;
}

export function flashSessionOptionsFromEnvironment(
	env: Readonly<Record<string, string | undefined>>,
): FlashSessionOptions {
	return Object.freeze({
		cookieName: flashCookieName(env),
		secret: requireConfiguredSecret(['SESSION_SECRET', 'OAUTH_STATE_SECRET'], 'flash-secret', env),
		production: isProductionEnv(env),
	});
}

function flashCookieName(env: Readonly<Record<string, string | undefined>>): string {
	return appCookieName('flash', env, env.FLASH_COOKIE_NAME);
}

type FlashLevel = 'success' | 'error' | 'info';

interface FlashMessage {
	level: FlashLevel;
	message: string;
}

function flashSignature(payload: string, issuedAt: number, options: FlashSessionOptions): string {
	return createHmac('sha256', purposeKey(options.secret, 'flash'))
		.update(`${payload}.${issuedAt}`)
		.digest('hex');
}

function signFlashPayload(payload: string, issuedAt: number, options: FlashSessionOptions): string {
	return `${payload}.${issuedAt}.${flashSignature(payload, issuedAt, options)}`;
}

function isFlashMessage(value: unknown): value is FlashMessage {
	if (typeof value !== 'object' || value === null || !('message' in value) || !('level' in value)) {
		return false;
	}

	if (!value.message || typeof value.message !== 'string') {
		return false;
	}

	return value.level === 'success' || value.level === 'error' || value.level === 'info';
}

function parseFlashCookie(cookieValue: string, options: FlashSessionOptions): FlashMessage | null {
	const parts = cookieValue.split('.');

	if (parts.length < 3) {
		return null;
	}

	const signature = parts.pop();

	const issuedAtRaw = parts.pop();

	const payload = parts.join('.');

	if (!signature || !issuedAtRaw || !payload) {
		return null;
	}

	const issuedAt = Number.parseInt(issuedAtRaw, 10);

	if (!Number.isFinite(issuedAt) || Date.now() - issuedAt > FLASH_TTL_MS) {
		return null;
	}

	const expectedBuffer = Buffer.from(flashSignature(payload, issuedAt, options));

	const actualBuffer = Buffer.from(signature);

	if (expectedBuffer.length !== actualBuffer.length) {
		return null;
	}

	if (!timingSafeEqual(expectedBuffer, actualBuffer)) {
		return null;
	}

	try {
		const parsed: unknown = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));

		return isFlashMessage(parsed) ? parsed : null;
	} catch {
		return null;
	}
}

function createFlashCookie(message: FlashMessage, options: FlashSessionOptions): string {
	const shown = { ...message, message: visitorText(message.message) };

	const payload = Buffer.from(JSON.stringify(shown), 'utf8').toString('base64url');

	const issuedAt = Date.now();

	const value = signFlashPayload(payload, issuedAt, options);

	const secure = options.production ? '; Secure' : '';

	const cookie = `${browserCookieName(options.cookieName, options.production)}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=60${secure}`;

	if (Buffer.byteLength(cookie) > MAX_COOKIE_BYTES) {
		throw new RangeError('The flash message is too long for a cookie: shorten it.');
	}

	return cookie;
}

function clearFlashCookie(options: FlashSessionOptions): string {
	const secure = options.production ? '; Secure' : '';

	return `${browserCookieName(options.cookieName, options.production)}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure}`;
}

function pullFlash(request: Request, options: FlashSessionOptions): FlashMessage | null {
	const cookieValue = readRequestCookie(
		request,
		browserCookieName(options.cookieName, options.production),
	);

	if (!cookieValue) {
		return null;
	}

	return parseFlashCookie(cookieValue, options);
}

function flashResponse(
	response: Response,
	message: FlashMessage,
	options: FlashSessionOptions,
): Response {
	const headers = new Headers(response.headers);

	headers.append('set-cookie', createFlashCookie(message, options));

	return new Response(response.body, {
		status: response.status,
		statusText: response.statusText,
		headers,
	});
}

/** Consumes the message just read, unless the response sets the next one. */
function withFlashClear(response: Response, options: FlashSessionOptions): Response {
	const cookie = `${browserCookieName(options.cookieName, options.production)}=`;

	if (response.headers.getSetCookie().some((value) => value.startsWith(cookie))) {
		return response;
	}

	const headers = new Headers(response.headers);

	headers.append('set-cookie', clearFlashCookie(options));

	return new Response(response.body, {
		status: response.status,
		statusText: response.statusText,
		headers,
	});
}

export type { FlashMessage };
export { createFlashCookie, flashCookieName, flashResponse, pullFlash, withFlashClear };
