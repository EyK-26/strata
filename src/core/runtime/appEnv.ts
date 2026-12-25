import { existsSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

type EnvRecord = Record<string, string | undefined>;

/**
 * App environments that may boot without production secret checks.
 * Staging is not in this set: it is typically internet-exposed with
 * production-like data, so it must use real secrets.
 */
const NON_PRODUCTION_APP_ENVS = new Set(['local', 'development', 'dev', 'test', 'testing', 'ci']);

/** `NODE_ENV` values that mark a non-production process when `APP_ENV` is unset. */
const NON_PRODUCTION_NODE_ENVS = new Set(['development', 'test']);

function normalizeEnvValue(value: string | undefined): string {
	return (value ?? '').trim().toLowerCase();
}

/**
 * Production unless the environment says otherwise, so a missing setting fails closed.
 *
 * - `APP_ENV=production` or `NODE_ENV=production`: production.
 * - `APP_ENV` set: production unless it is one of NON_PRODUCTION_APP_ENVS. Unrecognized
 *   values (`staging`, `prod`, typos) are production.
 * - `APP_ENV` unset: production unless `NODE_ENV` is `development` or `test` (`bun test`
 *   sets `test`).
 */
function isProductionEnv(env: EnvRecord = process.env): boolean {
	const appEnv = normalizeEnvValue(env.APP_ENV);

	const nodeEnv = normalizeEnvValue(env.NODE_ENV);

	if (appEnv === 'production' || nodeEnv === 'production') {
		return true;
	}

	if (appEnv === '') {
		return !NON_PRODUCTION_NODE_ENVS.has(nodeEnv);
	}

	return !NON_PRODUCTION_APP_ENVS.has(appEnv);
}

/** Only `APP_ENV=local` or `development`, and never a process that runs as production. */
function isDevelopmentEnv(env: EnvRecord): boolean {
	return ['local', 'development'].includes(normalizeEnvValue(env.APP_ENV)) && !isProductionEnv(env);
}

/** The nearest directory at or above `from` that holds src/app.ts. */
function findApplicationRoot(from: string): string | undefined {
	let directory = realpathSync(resolve(from));

	while (!existsSync(join(directory, 'src/app.ts'))) {
		const parent = dirname(directory);

		if (parent === directory) {
			return undefined;
		}

		directory = parent;
	}

	return directory;
}

/** True only for the exact string "true". Unset, "false", "0", "FALSE", and "off" are off. */
function envFlagEnabled(value: string | undefined): boolean {
	return value === 'true';
}

/**
 * The environment name the application reports: `APP_ENV` when set, otherwise the name the
 * production rule chose (`production`, or the `development`/`test` `NODE_ENV`). Never an
 * implied `local` for a process that runs as production.
 */
function effectiveAppEnv(env: EnvRecord = process.env): string {
	const appEnv = env.APP_ENV?.trim();

	if (appEnv) {
		return appEnv;
	}

	return isProductionEnv(env) ? 'production' : normalizeEnvValue(env.NODE_ENV);
}

const SECRET_SETTING =
	/SECRET|PASSWORD|TOKEN|PEPPER|CREDENTIAL|KEY(RING)?$|DSN|DATABASE_URL|REDIS_URL/i;

/** `text` without URL passwords and the values of the environment's secrets. */
function withoutSecrets(text: string, env: EnvRecord): string {
	let safe = text;

	// A short value would blank ordinary words.
	const secrets = Object.entries(env).flatMap(([name, value]) =>
		value && value.length >= 6 && SECRET_SETTING.test(name) ? [value] : [],
	);

	// Longest first: one that starts another would leave the rest of the longer one readable.
	for (const secret of secrets.sort((a, b) => b.length - a.length)) {
		safe = safe.replaceAll(secret, '[redacted]');
	}

	// After the values: a password with a raw "@" would otherwise be cut and no longer match.
	// The match runs to the last "@" of the authority, for the same reason.
	return safe.replace(/(:\/\/[^\s:/@]*:)[^\s/]+@/g, '$1[redacted]@');
}

export type { EnvRecord };
export {
	effectiveAppEnv,
	envFlagEnabled,
	findApplicationRoot,
	isDevelopmentEnv,
	isProductionEnv,
	NON_PRODUCTION_APP_ENVS,
	withoutSecrets,
};
