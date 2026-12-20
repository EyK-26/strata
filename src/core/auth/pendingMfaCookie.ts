import { createHmac, timingSafeEqual } from 'node:crypto';

import { readRequestCookie } from '../http/cookies';
import { isProductionEnv } from '../runtime/appEnv';
import { appKeyPrefix } from '../runtime/appKeyPrefix';
import { browserCookieName, purposeKey } from '../security/purposeKey';

const TTL = 600;

interface PendingMfaChallenge {
	userId: number;
	authVersion: number;
	scope?: string;
}

/** One snapshot for every write, read and clear: `__Host-<cookieName>` in production. */
interface PendingMfaCookieOptions {
	readonly secret: string;
	/** Name before the production `__Host-` prefix, `<APP_KEY_PREFIX>_mfa_pending` by default. */
	readonly cookieName: string;
	readonly production: boolean;
}

function pendingMfaCookieOptionsFromEnvironment(
	env: Readonly<Record<string, string | undefined>>,
	secret: string,
): PendingMfaCookieOptions {
	return Object.freeze({
		secret,
		cookieName: `${appKeyPrefix(env)}_mfa_pending`,
		production: isProductionEnv(env),
	});
}

function signature(payload: string, secret: string): string {
	if (!secret.trim()) {
		throw new Error('A pending MFA secret is required.');
	}

	return createHmac('sha256', purposeKey(secret, 'pending-mfa'))
		.update(`pending-mfa:${payload}`)
		.digest('hex');
}

function browserName({
	cookieName,
	production,
}: Pick<PendingMfaCookieOptions, 'cookieName' | 'production'>): string {
	if (!cookieName.trim()) {
		throw new Error('A pending MFA cookie name is required.');
	}

	return browserCookieName(cookieName, production);
}

function header(
	value: string,
	ttl: number,
	options: Pick<PendingMfaCookieOptions, 'cookieName' | 'production'>,
): string {
	return `${browserName(options)}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${ttl}${options.production ? '; Secure' : ''}`;
}

function createPendingMfaCookie(
	userId: number,
	authVersion: number,
	options: PendingMfaCookieOptions,
	scope?: string,
): string {
	if (
		!Number.isSafeInteger(userId) ||
		userId <= 0 ||
		!Number.isSafeInteger(authVersion) ||
		authVersion < 0 ||
		(scope !== undefined && !/^[a-f0-9]{64}$/u.test(scope))
	) {
		throw new Error('Invalid pending MFA account identity or version.');
	}

	const account = `${userId}.${authVersion}.${Date.now()}`;

	const payload = scope ? `v2.${account}.${scope}` : `v1.${account}`;

	return header(`${payload}.${signature(payload, options.secret)}`, TTL, options);
}

function readPendingMfaCookie(
	request: Request,
	options: PendingMfaCookieOptions,
): PendingMfaChallenge | null {
	const value = readRequestCookie(request, browserName(options));

	if (!value) {
		return null;
	}

	const parts = value.split('.');

	const scope = parts[0] === 'v2' ? parts[4] : undefined;

	if (!(
		(parts.length === 5 && parts[0] === 'v1') ||
		(parts.length === 6 && scope && /^[a-f0-9]{64}$/u.test(scope))
	)) {
		return null;
	}

	const fields = parts.slice(1, 4);

	if (
		fields.some((part) => !/^(0|[1-9][0-9]*)$/.test(part) || !Number.isSafeInteger(Number(part)))
	) {
		return null;
	}

	const userId = Number(parts[1]),
		authVersion = Number(parts[2]),
		issuedAt = Number(parts[3]);

	if (userId <= 0 || issuedAt > Date.now() || Date.now() - issuedAt > TTL * 1000) {
		return null;
	}

	const expected = Buffer.from(signature(parts.slice(0, -1).join('.'), options.secret));

	const actual = Buffer.from(parts.at(-1) ?? '');

	if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
		return null;
	}

	return { userId, authVersion, ...(scope ? { scope } : {}) };
}

function clearPendingMfaCookie(
	options: Pick<PendingMfaCookieOptions, 'cookieName' | 'production'>,
): string {
	return header('', 0, options);
}

export type { PendingMfaChallenge, PendingMfaCookieOptions };
export {
	clearPendingMfaCookie,
	createPendingMfaCookie,
	pendingMfaCookieOptionsFromEnvironment,
	readPendingMfaCookie,
};
