import { createHmac, timingSafeEqual } from 'node:crypto';

import { defineEnvSchema, resolveEnv } from '@getstrata/core/config/envSchema';

import { readRequestCookie } from '../http/cookies';
import { isProductionEnv } from '../runtime/appEnv';
import { appCookieName, requireConfiguredSecret, requireSigningKey } from '../runtime/appKeyPrefix';
import { browserCookieName, purposeKey } from '../security/purposeKey';

import { matchesAuthVersion } from './accountState';
import { sessionBrowserCookieName } from './sessionCookie';

const PASSWORD_CONFIRM_COOKIE = 'strata_password_confirmed';

const DEFAULT_PASSWORD_CONFIRM_TTL_SECONDS = 3 * 60 * 60;

function passwordConfirmCookieName(env: Readonly<Record<string, string | undefined>>): string {
	return appCookieName('password_confirmed', env, env.PASSWORD_CONFIRM_COOKIE_NAME);
}

/** The typed password-confirmation variables the framework reads, with their defaults. */
const passwordConfirmEnvSchema = defineEnvSchema({
	PASSWORD_CONFIRM_TIMEOUT: {
		integer: true,
		minimum: 1,
		default: String(DEFAULT_PASSWORD_CONFIRM_TTL_SECONDS),
	},
});

function passwordConfirmTtlSeconds(env: Readonly<Record<string, string | undefined>>): number {
	return resolveEnv(passwordConfirmEnvSchema, env).PASSWORD_CONFIRM_TIMEOUT;
}

export function passwordConfirmOptionsFromEnvironment(
	env: Readonly<Record<string, string | undefined>>,
): PasswordConfirmWriteOptions {
	return Object.freeze({
		cookieName: passwordConfirmCookieName(env),
		ttlSeconds: passwordConfirmTtlSeconds(env),
		production: isProductionEnv(env),
		secret: requireConfiguredSecret(
			['SESSION_SECRET', 'OAUTH_STATE_SECRET'],
			'session-secret',
			env,
		),
	});
}

export interface PasswordConfirmReadOptions {
	readonly production?: boolean;
	readonly secret: string;
	readonly cookieName: string;
	readonly ttlSeconds: number;
	/** Safe HTML destination after confirming an interrupted non-GET action. */
	readonly fallbackPath?: string;
	/** When configured, a proof is valid only for the browser session that confirmed it. */
	readonly sessionCookie?: Readonly<{ cookieName: string; production: boolean }>;
}

export interface PasswordConfirmWriteOptions extends PasswordConfirmReadOptions {
	readonly production: boolean;
}

function signPasswordConfirm(
	userId: number,
	confirmedAt: number,
	authVersion?: number,
	secret?: string,
	session?: string,
): string {
	const payload =
		authVersion === undefined
			? `${userId}.${confirmedAt}`
			: `v2.${userId}.${confirmedAt}.${authVersion}`;

	const signature = createHmac(
		'sha256',
		purposeKey(requireSigningKey(secret, 'password confirmation'), 'password-confirm'),
	)
		// Session cookies can use the same key and legacy userId.timestamp payload.
		// Bind the proof to confirmation so a session cannot satisfy this challenge.
		.update(`password-confirm:${payload}`)
		.update(session === undefined ? '' : `:${session}`)
		.digest('hex');

	return `${payload}.${signature}`;
}

function readConfirmingSession(
	request: Request | undefined,
	options: PasswordConfirmReadOptions,
): string | undefined {
	if (!request || !options.sessionCookie) {
		return undefined;
	}

	const { cookieName, production } = options.sessionCookie;

	return readRequestCookie(request, sessionBrowserCookieName(cookieName, production)) ?? undefined;
}

function hasFreshPasswordConfirmation(
	request: Request,
	userId: number,
	authVersion: number | undefined,
	options: PasswordConfirmReadOptions,
): boolean {
	const cookieValue = readRequestCookie(
		request,
		browserCookieName(options.cookieName, options.production === true),
	);

	if (!cookieValue) {
		return false;
	}

	const session = readConfirmingSession(request, options);

	if (options.sessionCookie && !session) {
		return false;
	}

	const parts = cookieValue.split('.');

	let proofVersion: number | undefined;

	if (parts.length === 5 && parts[0] === 'v2') {
		if (
			parts
				.slice(1, 4)
				.some((value) => !/^(0|[1-9][0-9]*)$/.test(value) || !Number.isSafeInteger(Number(value)))
		) {
			return false;
		}

		proofVersion = Number(parts[3]);
		parts.splice(3, 1);
		parts.shift();
	}

	if (parts.length !== 3 || !matchesAuthVersion(proofVersion, authVersion)) {
		return false;
	}

	const [userIdRaw, confirmedAtRaw, cookieSignature] = parts;

	const cookieUserId = Number.parseInt(String(userIdRaw), 10);

	const confirmedAt = Number.parseInt(String(confirmedAtRaw), 10);

	if (
		cookieUserId !== userId ||
		!Number.isInteger(cookieUserId) ||
		cookieUserId <= 0 ||
		!Number.isFinite(confirmedAt)
	) {
		return false;
	}

	if (Date.now() - confirmedAt > options.ttlSeconds * 1000) {
		return false;
	}

	const expectedSignature = signPasswordConfirm(
		cookieUserId,
		confirmedAt,
		proofVersion,
		options.secret,
		session,
	)
		.split('.')
		.pop();

	if (!expectedSignature || !cookieSignature) {
		return false;
	}

	const expectedBuffer = Buffer.from(expectedSignature);

	const actualBuffer = Buffer.from(cookieSignature);

	if (expectedBuffer.length !== actualBuffer.length) {
		return false;
	}

	return timingSafeEqual(expectedBuffer, actualBuffer);
}

function createPasswordConfirmCookie(
	userId: number,
	authVersion: number | undefined,
	options: PasswordConfirmWriteOptions,
	request?: Request,
): string {
	if (authVersion !== undefined && (!Number.isSafeInteger(authVersion) || authVersion < 0)) {
		throw new Error('Invalid authentication version.');
	}

	const confirmedAt = Date.now();

	const session = readConfirmingSession(request, options);

	if (options.sessionCookie && !session) {
		throw new Error('Password confirmation requires a browser session.');
	}

	const value = signPasswordConfirm(userId, confirmedAt, authVersion, options.secret, session);

	const secure = options.production ? '; Secure' : '';

	return `${browserCookieName(options.cookieName, options.production)}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${options.ttlSeconds}${secure}`;
}

function clearPasswordConfirmCookie(
	options: Pick<PasswordConfirmWriteOptions, 'production' | 'cookieName'>,
): string {
	const secure = options.production ? '; Secure' : '';

	return `${browserCookieName(options.cookieName, options.production)}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure}`;
}

export {
	passwordConfirmEnvSchema,
	clearPasswordConfirmCookie,
	createPasswordConfirmCookie,
	DEFAULT_PASSWORD_CONFIRM_TTL_SECONDS,
	hasFreshPasswordConfirmation,
	PASSWORD_CONFIRM_COOKIE,
	passwordConfirmCookieName,
	passwordConfirmTtlSeconds,
};
