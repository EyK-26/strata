import { createHmac, timingSafeEqual } from 'node:crypto';

import { defineEnvSchema, resolveEnv } from '@getstrata/core/config/envSchema';
import { ForbiddenError } from '@getstrata/core/errors/http';

import { readRequestCookie } from '../http/cookies';
import { readBasicCredentials, readBearerToken } from '../http/statelessAuth';
import { isProductionEnv } from '../runtime/appEnv';
import { appCookieName, requireConfiguredSecret, requireSigningKey } from '../runtime/appKeyPrefix';
import { browserCookieName, purposeKey } from '../security/purposeKey';

import { isValidAuthVersion, matchesAuthVersion } from './accountState';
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
	readonly apiTokenScheme?: string;
}

export interface PasswordConfirmWriteOptions extends PasswordConfirmReadOptions {
	readonly production: boolean;
}

/** The one proof format: `v2.<userId>.<confirmedAt>.<authVersion>.<signature>`. */
const PROOF_FIELD = /^(0|[1-9][0-9]*)$/;

function proofPayload(userId: number, confirmedAt: number, authVersion: number): string {
	return `v2.${userId}.${confirmedAt}.${authVersion}`;
}

function proofSignature(
	payload: string,
	secret: string,
	credentialBinding: string | undefined,
): string {
	return (
		createHmac(
			'sha256',
			purposeKey(requireSigningKey(secret, 'password confirmation'), 'password-confirm'),
		)
			// Session cookies can use the same key. Bind the proof to confirmation so a session
			// cannot satisfy this challenge.
			.update(`password-confirm:${payload}`)
			.update(credentialBinding === undefined ? '' : `:${credentialBinding}`)
			.digest('hex')
	);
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
		const token =
			readBearerToken(request) ??
			(options.apiTokenScheme && readBearerToken(request, options.apiTokenScheme));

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

/**
 * A confirmation is fresh only when its proof names this user and the principal's current
 * credential epoch. A proof without an epoch or with a stale one, a principal without a valid
 * epoch, and any other format are not confirmations: the user confirms the password again.
 */
function hasFreshPasswordConfirmation(
	request: Request,
	userId: number,
	authVersion: number,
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

	const [format, userIdRaw, confirmedAtRaw, proofVersionRaw, cookieSignature, ...rest] =
		cookieValue.split('.');

	const fields = [userIdRaw, confirmedAtRaw, proofVersionRaw];

	if (
		format !== 'v2' ||
		!cookieSignature ||
		rest.length > 0 ||
		fields.some(
			(value) =>
				value === undefined || !PROOF_FIELD.test(value) || !Number.isSafeInteger(Number(value)),
		)
	) {
		return false;
	}

	const cookieUserId = Number(userIdRaw);

	const confirmedAt = Number(confirmedAtRaw);

	const proofVersion = Number(proofVersionRaw);

	if (
		cookieUserId !== userId ||
		cookieUserId <= 0 ||
		!matchesAuthVersion(proofVersion, authVersion)
	) {
		return false;
	}

	if (Date.now() - confirmedAt > options.ttlSeconds * 1000) {
		return false;
	}

	const expectedBuffer = Buffer.from(
		proofSignature(
			proofPayload(cookieUserId, confirmedAt, proofVersion),
			options.secret,
			credential,
		),
	);

	const actualBuffer = Buffer.from(cookieSignature);

	if (expectedBuffer.length !== actualBuffer.length) {
		return false;
	}

	return timingSafeEqual(expectedBuffer, actualBuffer);
}

function createPasswordConfirmCookie(
	userId: number,
	authVersion: number,
	options: PasswordConfirmWriteOptions,
	request?: Request,
): string {
	if (!isValidAuthVersion(authVersion)) {
		throw new Error('Invalid authentication version.');
	}

	const confirmedAt = Date.now();

	const credential = readConfirmingCredential(request, options);

	if (options.sessionCookie && !credential) {
		throw new ForbiddenError(
			'Password confirmation requires a browser session or Authorization credential.',
		);
	}

	const payload = proofPayload(userId, confirmedAt, authVersion);

	const value = `${payload}.${proofSignature(payload, options.secret, credential)}`;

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
