import { createHmac, timingSafeEqual } from 'node:crypto';

import { defineEnvSchema, resolveEnv } from '@getstrata/core/config/envSchema';
import { ForbiddenError } from '@getstrata/core/errors/http';

import { readRequestCookie } from '../http/cookies';
import { readBasicCredentials, readBearerToken } from '../http/statelessAuth';
import { isProductionEnv } from '../runtime/appEnv';
import { appCookieName, requireConfiguredSecret, requireSigningKey } from '../runtime/appKeyPrefix';
import { browserCookieName, purposeKey } from '../security/purposeKey';

import { isValidAuthVersion, matchesAuthVersion } from './accountState';
import { currentAuthUser, currentCredentialSource, isTokenCredential } from './authContext';
import { sessionBrowserCookieName } from './sessionCookie';

const PASSWORD_CONFIRM_COOKIE = 'strata_password_confirmed';

/** Where a token or Basic client sends the proof back. Such clients keep no cookies. */
const PASSWORD_CONFIRM_HEADER = 'X-Password-Confirmation';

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
			['SIGNED_URL_SECRET', 'SESSION_SECRET', 'OAUTH_STATE_SECRET'],
			'signed-url-secret',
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
	/** When configured, bind a browser proof to the session cookie it was made with. */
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

/** A token or Basic credential: the client sends its proof in a header, not a cookie. */
function usesHeaderConfirmation(): boolean {
	const source = currentCredentialSource();

	return source === 'basic' || isTokenCredential(currentAuthUser(), source);
}

/** What a header proof is bound to: the API token, else the exact bearer or Basic credential. */
function readHeaderCredential(
	request: Request,
	options: PasswordConfirmReadOptions,
): string | undefined {
	const tokenId = currentAuthUser()?.tokenId;

	if (tokenId !== undefined) {
		return JSON.stringify(['token', tokenId]);
	}

	if (currentCredentialSource() === 'basic') {
		const credentials = readBasicCredentials(request);

		return credentials
			? JSON.stringify(['basic', credentials.username, credentials.password])
			: undefined;
	}

	const token =
		readBearerToken(request) ??
		(options.apiTokenScheme && readBearerToken(request, options.apiTokenScheme));

	return token ? JSON.stringify(['bearer', token]) : undefined;
}

/** The session a cookie proof is bound to; `undefined` when the request presents none. */
function readSessionCredential(
	request: Request | undefined,
	options: PasswordConfirmReadOptions,
): string | undefined {
	if (!request || !options.sessionCookie || currentCredentialSource() === 'guest') {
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
	const header = usesHeaderConfirmation();

	const proof = header
		? request.headers.get(PASSWORD_CONFIRM_HEADER)?.trim()
		: readRequestCookie(
				request,
				browserCookieName(options.cookieName, options.production === true),
			);

	if (!proof) {
		return false;
	}

	const credential = header
		? readHeaderCredential(request, options)
		: readSessionCredential(request, options);

	if (!credential && (header || options.sessionCookie)) {
		return false;
	}

	const [format, userIdRaw, confirmedAtRaw, proofVersionRaw, proofSignatureRaw, ...rest] =
		proof.split('.');

	const fields = [userIdRaw, confirmedAtRaw, proofVersionRaw];

	if (
		format !== 'v2' ||
		!proofSignatureRaw ||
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

	const actualBuffer = Buffer.from(proofSignatureRaw);

	if (expectedBuffer.length !== actualBuffer.length) {
		return false;
	}

	return timingSafeEqual(expectedBuffer, actualBuffer);
}

function signProof(
	userId: number,
	authVersion: number,
	options: PasswordConfirmWriteOptions,
	credential: string | undefined,
	confirmedAt: number,
): string {
	if (!isValidAuthVersion(authVersion)) {
		throw new Error('Invalid authentication version.');
	}

	const payload = proofPayload(userId, confirmedAt, authVersion);

	return `${payload}.${proofSignature(payload, options.secret, credential)}`;
}

/** The proof a token or Basic client returns in `X-Password-Confirmation`. */
function createPasswordConfirmToken(
	userId: number,
	authVersion: number,
	options: PasswordConfirmWriteOptions,
	request: Request,
): { confirmation: string; expiresAt: Date } {
	const credential = readHeaderCredential(request, options);

	if (!credential) {
		throw new ForbiddenError('Password confirmation requires an Authorization credential.');
	}

	// The reported expiry and the signed time come from one reading of the clock.
	const confirmedAt = Date.now();

	return {
		confirmation: signProof(userId, authVersion, options, credential, confirmedAt),
		expiresAt: new Date(confirmedAt + options.ttlSeconds * 1000),
	};
}

function createPasswordConfirmCookie(
	userId: number,
	authVersion: number,
	options: PasswordConfirmWriteOptions,
	request?: Request,
): string {
	const credential = readSessionCredential(request, options);

	if (options.sessionCookie && !credential) {
		throw new ForbiddenError('Password confirmation requires a browser session.');
	}

	const value = signProof(userId, authVersion, options, credential, Date.now());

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
	createPasswordConfirmToken,
	DEFAULT_PASSWORD_CONFIRM_TTL_SECONDS,
	hasFreshPasswordConfirmation,
	PASSWORD_CONFIRM_COOKIE,
	PASSWORD_CONFIRM_HEADER,
	passwordConfirmCookieName,
	passwordConfirmTtlSeconds,
	usesHeaderConfirmation,
};
