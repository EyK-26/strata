import type { EnvRecord } from '@getstrata/core/runtime/appEnv';
import { isProductionEnv } from '@getstrata/core/runtime/appEnv';

/**
 * Apply the production boot's settings and secrets rules to the caller's environment without
 * booting the application. Values are never printed.
 */
async function secretsCheckCommand(environment: EnvRecord): Promise<void> {
	if (!isProductionEnv(environment)) {
		throw new Error(
			'secrets:check applies the production rules. Run it with the deployment environment, for example APP_ENV=production bun strata secrets:check.',
		);
	}

	const [{ frameworkEnvSchema }, { validateEnv }, { assertProductionSecrets }] = await Promise.all([
		import('@getstrata/bootstrap'),
		import('@getstrata/core/config/envSchema'),
		import('@getstrata/bootstrap/secretsGuard'),
	]);

	validateEnv(frameworkEnvSchema, environment);
	assertProductionSecrets({ ...environment });
	console.log('Production settings and secrets checks passed for this environment.');
}

export { secretsCheckCommand };
