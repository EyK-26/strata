import { createHmac, timingSafeEqual } from 'node:crypto';

import { defineEnvSchema, resolveEnv } from '@getstrata/core/config/envSchema';
import { ForbiddenError } from '@getstrata/core/errors/http';

import { readRequestCookie } from '../http/cookies';
import { readBasicCredentials, readBearerToken } from '../http/statelessAuth';
import { isProductionEnv } from '../runtime/appEnv';
import { appCookieName, requireConfiguredSecret, requireSigningKey } from '../runtime/appKeyPrefix';
import { browserCookieName, purposeKey } from '../security/purposeKey';

import { matchesAuthVersion } from './accountState';
import { currentCredentialSource } from './authContext';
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
	/** When configured, bind a proof to the selected browser or Authorization credential. */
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
	credentialBinding?: string,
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
		.update(credentialBinding === undefined ? '' : `:${credentialBinding}`)
		.digest('hex');

	return `${payload}.${signature}`;
}

function readConfirmingCredential(
	request: Request | undefined,
	options: PasswordConfirmReadOptions,
): string | undefined {
	if (!request || !options.sessionCookie) {
		return undefined;
	}

	const source = currentCredentialSource();

	if (source === 'bearer') {
		const token = readBearerToken(request);

		return token ? JSON.stringify(['bearer', token]) : undefined;
	}

	if (source === 'basic') {
		const credentials = readBasicCredentials(request);

		return credentials
			? JSON.stringify(['basic', credentials.username, credentials.password])
			: undefined;
	}

	if (source === 'guest') {
		return undefined;
	}

	const { cookieName, production } = options.sessionCookie;

	const session = readRequestCookie(request, sessionBrowserCookieName(cookieName, production));

	return session ? JSON.stringify(['session', session]) : undefined;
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

	const credential = readConfirmingCredential(request, options);

	if (options.sessionCookie && !credential) {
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
		credential,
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

	const credential = readConfirmingCredential(request, options);

	if (options.sessionCookie && !credential) {
		throw new ForbiddenError(
			'Password confirmation requires a browser session or Authorization credential.',
		);
	}

	const value = signPasswordConfirm(userId, confirmedAt, authVersion, options.secret, credential);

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
