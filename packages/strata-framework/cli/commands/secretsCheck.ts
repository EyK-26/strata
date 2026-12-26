import type { EnvRecord } from '#core/runtime/appEnv';
import { isProductionEnv } from '#core/runtime/appEnv';

import { loadApplication } from '../loadApplication.ts';
import type { StrataAppConfig } from '../types.ts';

/**
 * Apply the boot's settings and secrets rules to the caller's environment without
 * booting the application. With src/app.ts, its own settings apply exactly as at boot. Values
 * are never printed.
 */
async function secretsCheckCommand(environment: EnvRecord, app?: StrataAppConfig): Promise<void> {
	if (app?.application) {
		const application = await loadApplication(app);

		const snapshot = Object.freeze({ ...environment });

		application.checkEnvironment(snapshot);
		await application.checkModelKeys(snapshot);
	} else {
		const [{ frameworkEnvSchema }, { validateEnv }, { assertProductionSecrets }] =
			await Promise.all([
				import('#bootstrap/env'),
				import('#core/config/envSchema'),
				import('#bootstrap/secretsGuard'),
			]);

		console.warn(
			'No src/app.ts here, so only the environment is checked, without application defaults.',
		);
		validateEnv(frameworkEnvSchema, environment);
		assertProductionSecrets({ ...environment });
	}

	console.log(
		isProductionEnv(environment)
			? 'Production settings and secrets checks passed for this environment.'
			: 'Settings checks passed. Use the deployment environment to apply production secrets rules.',
	);
}

export { secretsCheckCommand };
