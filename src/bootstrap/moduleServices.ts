import { CORE_QUEUE_TOKEN } from '@getstrata/core/contracts/serviceTokens';

import type { AppDependencies, ModuleServices } from './contracts';

/** Resolve only requested capabilities, after application providers have selected them. */
export function createModuleServices(dependencies: AppDependencies): ModuleServices {
	return Object.freeze({
		get queue() {
			return dependencies.container.resolve(CORE_QUEUE_TOKEN);
		},
	});
}
