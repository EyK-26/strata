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

/** True only for the exact string "true". Unset, "false", "0", "FALSE", and "off" are off. */
function envFlagEnabled(value: string | undefined): boolean {
	return value === 'true';
}

/**
 * A security feature that is on unless explicitly `"false"`: unset or blank means on. Used for
 * `FEATURE_EMAIL_VERIFICATION` and `FEATURE_MFA`, so a deployment that forgets the variable
 * (a container image never sees `.env`) keeps the protection instead of silently dropping it.
 */
function envFlagOnUnlessFalse(value: string | undefined): boolean {
	return value?.trim() !== 'false';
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

export type { EnvRecord };
export {
	effectiveAppEnv,
	envFlagEnabled,
	envFlagOnUnlessFalse,
	isDevelopmentEnv,
	isProductionEnv,
	NON_PRODUCTION_APP_ENVS,
};
