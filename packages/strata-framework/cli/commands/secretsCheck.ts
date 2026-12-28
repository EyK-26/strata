import { isProductionEnv } from '#core/runtime/appEnv';

import { loadApplication } from '../loadApplication.ts';
import type { CommandInput, StrataAppConfig } from '../types.ts';

/**
 * Apply the application's settings and secrets rules to the caller's environment, as its boot
 * does, without booting it. Values are never printed.
 */
async function run(
	app: StrataAppConfig,
	{ environment }: Pick<CommandInput, 'environment'>,
): Promise<void> {
	const application = await loadApplication(app);

	application.checkEnvironment(environment);
	await application.checkModelKeys(environment);

	console.log(
		isProductionEnv(environment)
			? 'Production settings and secrets checks passed for this environment.'
			: 'Settings checks passed. Use the deployment environment to apply production secrets rules.',
	);
}

export { run };
