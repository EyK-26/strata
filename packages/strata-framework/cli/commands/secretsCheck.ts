import type { EnvRecord } from '#core/runtime/appEnv';
import { isProductionEnv } from '#core/runtime/appEnv';

import { loadApplication } from '../loadApplication.ts';
import type { StrataAppConfig } from '../types.ts';

/**
 * Apply the application's settings and secrets rules to the caller's environment, as its boot
 * does, without booting it. Values are never printed.
 */
async function secretsCheckCommand(environment: EnvRecord, app: StrataAppConfig): Promise<void> {
	const application = await loadApplication(app);

	const snapshot = Object.freeze({ ...environment });

	application.checkEnvironment(snapshot);
	await application.checkModelKeys(snapshot);

	console.log(
		isProductionEnv(environment)
			? 'Production settings and secrets checks passed for this environment.'
			: 'Settings checks passed. Use the deployment environment to apply production secrets rules.',
	);
}

export { secretsCheckCommand };
