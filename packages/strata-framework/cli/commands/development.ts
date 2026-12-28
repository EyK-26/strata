import { isProductionEnv } from '#core/runtime/appEnv';

import type { CommandInput } from '../types.ts';

/** Refuses a command that runs only in local, development and test environments. */
function assertDevelopment(name: string, environment: CommandInput['environment']): void {
	if (isProductionEnv(environment)) {
		throw new Error(`${name} is disabled outside development and test environments.`);
	}
}

export { assertDevelopment };
