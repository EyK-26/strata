import { pathToFileURL } from 'node:url';

import type { EnvRecord } from '@getstrata/core/runtime/appEnv';
import { isProductionEnv } from '@getstrata/core/runtime/appEnv';

/** What `defineApp` returns: resolves an environment as the boot does, without starting. */
type CheckEnvironment = (environment: EnvRecord) => void;

async function applicationCheck(applicationPath: string): Promise<CheckEnvironment | undefined> {
	const loaded: { checkEnvironment?: unknown } = await import(pathToFileURL(applicationPath).href);

	const check = loaded.checkEnvironment;

	return typeof check === 'function'
		? (environment) => {
				check(environment);
			}
		: undefined;
}

/**
 * Apply the production boot's settings and secrets rules to the caller's environment without
 * booting the application. With the application entry from strata.config.ts, its own defaults
 * apply exactly as at boot. Values are never printed.
 */
async function secretsCheckCommand(
	environment: EnvRecord,
	applicationPath?: string,
): Promise<void> {
	if (!isProductionEnv(environment)) {
		throw new Error(
			'secrets:check applies the production rules. Run it with the deployment environment, for example APP_ENV=production bun strata secrets:check.',
		);
	}

	const check = applicationPath ? await applicationCheck(applicationPath) : undefined;

	if (check) {
		check(Object.freeze({ ...environment }));
	} else {
		const [{ frameworkEnvSchema }, { validateEnv }, { assertProductionSecrets }] =
			await Promise.all([
				import('@getstrata/bootstrap'),
				import('@getstrata/core/config/envSchema'),
				import('@getstrata/bootstrap/secretsGuard'),
			]);

		console.warn(
			applicationPath
				? `${applicationPath} does not export checkEnvironment from defineApp, so the application's defaults are not applied. Export it next to bootstrapApp.`
				: 'No application entry in strata.config.ts, so only the environment is checked, without application defaults.',
		);
		validateEnv(frameworkEnvSchema, environment);
		assertProductionSecrets({ ...environment });
	}

	console.log('Production settings and secrets checks passed for this environment.');
}

export { secretsCheckCommand };
