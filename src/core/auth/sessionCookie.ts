import { createHmac, timingSafeEqual } from 'node:crypto';

import { defineEnvSchema, resolveEnv } from '@getstrata/core/config/envSchema';

import { readRequestCookie } from '../http/cookies';
import { isProductionEnv } from '../runtime/appEnv';
import { appCookieName, requireConfiguredSecret } from '../runtime/appKeyPrefix';
import { browserCookieName, purposeKey } from '../security/purposeKey';

import { isValidAuthVersion } from './accountState';

const SESSION_COOKIE = 'strata_session';

const SESSION_TTL_SECONDS = 60 * 60 * 24 * 7;

const SESSION_REMEMBER_TTL_SECONDS = 60 * 60 * 24 * 30;

/** The typed session variables the framework reads, with the defaults it applies. */
const sessionEnvSchema = defineEnvSchema({
	SESSION_TTL_SECONDS: { integer: true, minimum: 1, default: String(SESSION_TTL_SECONDS) },
	SESSION_REMEMBER_TTL_SECONDS: {
		integer: true,
		minimum: 1,
		default: String(SESSION_REMEMBER_TTL_SECONDS),
	},
});

interface CreateSessionCookieOptions {
	remember?: boolean;
	/** The account's current credential epoch; a session is refused once it advances. */
	authVersion: number;
}

interface SignedSession {
	userId: number;
	issuedAt: number;
	authVersion: number;
}

export interface SessionWriteOptions extends SessionReadOptions {
	readonly ttlSeconds: number;
	readonly rememberTtlSeconds: number;
	readonly production: boolean;
}

export function sessionCookieOptionsFromEnvironment(
	env: Readonly<Record<string, string | undefined>>,
): SessionWriteOptions {
	return Object.freeze({
		cookieName: sessionCookieName(env),
		secret: requireConfiguredSecret(['SESSION_SECRET'], 'session-secret', env),
		ttlSeconds: sessionTtlSeconds(env),
		rememberTtlSeconds: sessionRememberTtlSeconds(env),
		production: isProductionEnv(env),
	});
}

/** The reader takes each session's lifetime from its signed payload. */
export interface SessionReadOptions {
	readonly production?: boolean;
	readonly cookieName: string;
	readonly secret: string;
}

export function createSessionReader(
	options: SessionReadOptions,
): (request: Request) => SignedSession | null {
	const snapshot = Object.freeze({ ...options });

	if (!snapshot.cookieName || !snapshot.secret) {
		throw new TypeError('Invalid session reader configuration.');
	}

	return (request) => readSession(request, snapshot);
}

function sessionCookieName(env: Readonly<Record<string, string | undefined>>): string {
	return appCookieName('session', env, env.SESSION_COOKIE_NAME);
}

/** Browser-visible cookie name shared by every session read, write and clear path. */
function sessionBrowserCookieName(cookieName: string, production: boolean): string {
	return browserCookieName(cookieName, production);
}

function sessionTtlSeconds(env: Readonly<Record<string, string | undefined>>): number {
	const { SESSION_TTL_SECONDS } = sessionEnvSchema;

	return resolveEnv({ SESSION_TTL_SECONDS }, env).SESSION_TTL_SECONDS;
}

function sessionRememberTtlSeconds(env: Readonly<Record<string, string | undefined>>): number {
	const { SESSION_REMEMBER_TTL_SECONDS } = sessionEnvSchema;

	return resolveEnv({ SESSION_REMEMBER_TTL_SECONDS }, env).SESSION_REMEMBER_TTL_SECONDS;
}

function missingSessionSecret(): never {
	throw new TypeError('Explicit session secret is required.');
}

/** The one session format: `v2.<userId>.<issuedAt>.<ttlSeconds>.<authVersion>.<signature>`. */
function sessionPayload(
	userId: number,
	issuedAt: number,
	ttlSeconds: number,
	authVersion: number,
): string {
	return `v2.${userId}.${issuedAt}.${ttlSeconds}.${authVersion}`;
}

function sessionSignature(payload: string, secret: string | undefined): string {
	return createHmac('sha256', purposeKey(secret ?? missingSessionSecret(), 'session'))
		.update(payload)
		.digest('hex');
}

const SESSION_FIELD = /^(0|[1-9][0-9]*)$/;

/**
 * Only the current format is a session: a cookie without an epoch, with non-canonical fields
 * or in any other format is ignored, and its holder signs in again.
 */
function readSession(request: Request, options: SessionReadOptions): SignedSession | null {
	const cookieValue = readRequestCookie(
		request,
		browserCookieName(options.cookieName, options.production === true),
	);

	if (!cookieValue) {
		return null;
	}

	const [format, userIdRaw, issuedAtRaw, ttlRaw, authVersionRaw, cookieSignature, ...rest] =
		cookieValue.split('.');

	const fields = [userIdRaw, issuedAtRaw, ttlRaw, authVersionRaw];

	if (
		format !== 'v2' ||
		!cookieSignature ||
		rest.length > 0 ||
		fields.some(
			(value) =>
				value === undefined || !SESSION_FIELD.test(value) || !Number.isSafeInteger(Number(value)),
		)
	) {
		return null;
	}

	const userId = Number(userIdRaw);

	const issuedAt = Number(issuedAtRaw);

	const ttlSeconds = Number(ttlRaw);

	const authVersion = Number(authVersionRaw);

	if (userId <= 0 || ttlSeconds <= 0 || Date.now() - issuedAt > ttlSeconds * 1000) {
		return null;
	}

	const expectedBuffer = Buffer.from(
		sessionSignature(sessionPayload(userId, issuedAt, ttlSeconds, authVersion), options.secret),
	);

	const actualBuffer = Buffer.from(cookieSignature);

	if (
		expectedBuffer.length !== actualBuffer.length ||
		!timingSafeEqual(expectedBuffer, actualBuffer)
	) {
		return null;
	}

	return { userId, issuedAt, authVersion };
}

function readSessionUserId(request: Request, options: SessionReadOptions): number | null {
	return readSession(request, options)?.userId ?? null;
}

interface SessionCookieDetails {
	authVersion: number;
	header: string;
	userId: number;
	issuedAt: number;
	ttlSeconds: number;
}

function createSessionCookieDetails(
	userId: number,
	options: CreateSessionCookieOptions,
	config: SessionWriteOptions,
): SessionCookieDetails {
	const authVersion = options?.authVersion;

	if (!isValidAuthVersion(authVersion)) {
		throw new RangeError('authVersion must be a non-negative safe integer.');
	}

	const issuedAt = Date.now();

	const ttlSeconds = options.remember ? config.rememberTtlSeconds : config.ttlSeconds;

	const payload = sessionPayload(userId, issuedAt, ttlSeconds, authVersion);

	const value = `${payload}.${sessionSignature(payload, config.secret)}`;

	const secure = config.production ? '; Secure' : '';

	return {
		header: `${browserCookieName(config.cookieName, config.production)}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${ttlSeconds}${secure}`,
		userId,
		issuedAt,
		ttlSeconds,
		authVersion,
	};
}

function createSessionCookie(
	userId: number,
	options: CreateSessionCookieOptions,
	config: SessionWriteOptions,
): string {
	return createSessionCookieDetails(userId, options, config).header;
}

function clearSessionCookie(
	config: Pick<SessionWriteOptions, 'production' | 'cookieName'>,
): string {
	const secure = config.production ? '; Secure' : '';

	return `${browserCookieName(config.cookieName, config.production)}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure}`;
}

export type { CreateSessionCookieOptions, SessionCookieDetails, SignedSession };
export {
	sessionEnvSchema,
	clearSessionCookie,
	createSessionCookie,
	createSessionCookieDetails,
	readSession,
	readSessionUserId,
	SESSION_COOKIE,
	sessionBrowserCookieName,
	SESSION_REMEMBER_TTL_SECONDS,
	SESSION_TTL_SECONDS,
	sessionCookieName,
	sessionRememberTtlSeconds,
	sessionTtlSeconds,
};
