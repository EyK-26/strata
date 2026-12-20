import { randomBytes } from 'node:crypto';

import { browserCookieName } from '../security/purposeKey';

import { effectiveAppEnv, type EnvRecord, isProductionEnv } from './appEnv';

function appKeyPrefix(env: EnvRecord = process.env): string {
	return env.APP_KEY_PREFIX?.trim() || 'strata';
}

function appCookieName(kind: string, env: EnvRecord = process.env, override?: string): string {
	return browserCookieName(
		override?.trim() || `${appKeyPrefix(env)}_${kind}`,
		isProductionEnv(env),
	);
}

const DEVELOPMENT_SECRETS = Symbol.for('strata.developmentSecrets');

/**
 * One store per process on `globalThis`: every bundled copy of this module (each package
 * entry inlines its own) must hand out the same secret, or a token hashed through one entry
 * would not verify through another.
 */
function developmentSecrets(): Map<string, string> {
	const existing: unknown = Reflect.get(globalThis, DEVELOPMENT_SECRETS);

	if (existing instanceof Map) {
		return existing;
	}

	const created = new Map<string, string>();

	Object.defineProperty(globalThis, DEVELOPMENT_SECRETS, { value: created });

	return created;
}

/**
 * A random secret per app prefix and kind, fixed for this process: nothing outside it can
 * guess it, and two apps in one process never share one.
 */
function developmentSecret(kind: string, env: EnvRecord): string {
	const secrets = developmentSecrets();

	const id = JSON.stringify([appKeyPrefix(env), kind]);

	let secret = secrets.get(id);

	if (secret === undefined) {
		secret = randomBytes(32).toString('base64url');
		secrets.set(id, secret);
	}

	return secret;
}

/**
 * Use the first configured secret. Production must configure one, and its error names every
 * accepted variable. Development and tests fall back to a random secret per process, so values
 * signed by one process (a queue worker, a second server) only verify in another when `.env`
 * sets the secret.
 */
function requireConfiguredSecret(
	names: readonly string[],
	devKind: string,
	env: EnvRecord = process.env,
): string {
	for (const name of names) {
		const value = env[name]?.trim();

		if (value) {
			return value;
		}
	}

	if (isProductionEnv(env)) {
		// Name every variable that would satisfy the check: an API-only app sets CSRF_SECRET,
		// not the SESSION_SECRET listed first.
		const wanted = names.length === 1 ? names[0] : `One of ${names.join(', ')}`;

		throw new Error(
			`${wanted} must be set outside development. Do not derive secrets from the app name.`,
		);
	}

	return developmentSecret(devKind, env);
}

function smtpEhloHost(env: EnvRecord): string {
	const raw = env.MAIL_EHLO?.trim() || `${appKeyPrefix(env)}.local`;

	const safe = raw.replace(/[^a-zA-Z0-9.-]/g, '');

	return safe || 'strata.local';
}

function siemEventType(env: EnvRecord): string {
	return env.SIEM_EVENT_TYPE?.trim() || `${appKeyPrefix(env)}.audit`;
}

function appUserAgent(env: EnvRecord): string {
	return env.APP_USER_AGENT?.trim() || appKeyPrefix(env);
}

function otelServiceName(env: EnvRecord): string {
	return env.OTEL_SERVICE_NAME?.trim() || `${appKeyPrefix(env)}-api`;
}

function webhookSignatureHeader(env: EnvRecord): string {
	return env.WEBHOOK_SIGNATURE_HEADER?.trim() || `x-${appKeyPrefix(env)}-signature`;
}

function appDisplayName(env: EnvRecord = process.env): string {
	return env.APP_NAME?.trim() || 'Strata';
}

function appEnv(env: EnvRecord): string {
	return effectiveAppEnv(env);
}

function appUrl(env: EnvRecord): string {
	return (env.APP_URL?.trim() || 'http://localhost:3000').replace(/\/$/, '');
}

function apiPrefix(env: EnvRecord): string {
	const raw = env.API_PREFIX?.trim() || '/api/v1';

	const withSlash = raw.startsWith('/') ? raw : `/${raw}`;

	const trimmed = withSlash.replace(/\/+$/, '');

	return trimmed || '/api/v1';
}

// TypeScript class declarations in an ES module use strict binding identifiers.
const reservedClassNames = new Set(
	'any arguments await bigint boolean break case catch class const continue debugger default delete do else enum eval export extends false finally for function globalThis if implements import in instanceof interface let never new null number object package private protected public return static string super switch symbol this throw true try typeof undefined unknown var void while with yield'.split(
		' ',
	),
);

function isSdkClassName(name: string): boolean {
	return /^[A-Za-z_$][\w$]*$/.test(name) && !reservedClassNames.has(name);
}

function sdkClientClassName(env: EnvRecord): string {
	const override = env.APP_SDK_CLASS?.trim();

	if (override && isSdkClassName(override)) {
		return override;
	}

	const fromName = appDisplayName(env).replace(/[^A-Za-z0-9]/g, '');

	return fromName ? `${/^\d/.test(fromName) ? 'App' : ''}${fromName}Client` : 'AppClient';
}

/** An HMAC key a signer may use; a blank key would let anyone compute the signature. */
function requireSigningKey(secret: unknown, purpose: string): string {
	if (typeof secret !== 'string' || secret.trim() === '') {
		throw new TypeError(`Explicit ${purpose} secret is required.`);
	}

	return secret;
}

export {
	apiPrefix,
	appCookieName,
	appDisplayName,
	appEnv,
	appKeyPrefix,
	appUrl,
	appUserAgent,
	otelServiceName,
	requireConfiguredSecret,
	requireSigningKey,
	sdkClientClassName,
	siemEventType,
	smtpEhloHost,
	webhookSignatureHeader,
};
