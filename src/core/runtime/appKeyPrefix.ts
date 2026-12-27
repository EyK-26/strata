import { randomBytes } from 'node:crypto';

import { browserCookieName } from '../security/purposeKey';

import { type EnvRecord, isProductionEnv } from './appEnv';

function appKeyPrefix(env: EnvRecord = process.env): string {
	return env.APP_KEY_PREFIX?.trim() || 'strata';
}

function appCookieName(kind: string, env: EnvRecord = process.env, override?: string): string {
	return browserCookieName(
		override?.trim() || `${appKeyPrefix(env)}_${kind}`,
		isProductionEnv(env),
	);
}

/** One random secret per application and kind, for this process. */
const developmentSecrets = new Map<string, string>();

/**
 * A random secret per app prefix and kind, fixed for this process: nothing outside it can
 * guess it, and two apps in one process never share one.
 */
function developmentSecret(kind: string, env: EnvRecord): string {
	const id = JSON.stringify([appKeyPrefix(env), kind]);

	let secret = developmentSecrets.get(id);

	if (secret === undefined) {
		secret = randomBytes(32).toString('base64url');
		developmentSecrets.set(id, secret);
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

/** An HMAC key a signer may use; a blank key would let anyone compute the signature. */
function requireSigningKey(secret: unknown, purpose: string): string {
	if (typeof secret !== 'string' || secret.trim() === '') {
		throw new TypeError(`Explicit ${purpose} secret is required.`);
	}

	return secret;
}

export {
	appCookieName,
	appDisplayName,
	appKeyPrefix,
	appUserAgent,
	otelServiceName,
	requireConfiguredSecret,
	requireSigningKey,
	smtpEhloHost,
	webhookSignatureHeader,
};
