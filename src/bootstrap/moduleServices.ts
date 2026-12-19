import { CORE_QUEUE_TOKEN } from '@getstrata/core/contracts/serviceTokens';
import { createServiceToken } from '@getstrata/core/contracts/token';
import { CORE_VIEW_RENDERER_TOKEN } from '@getstrata/core/view/tokens';

import type { AppDependencies, ModuleServices } from './contracts';

export const APPLICATION_OUTBOX =
	createServiceToken<ModuleServices['outbox']>('application.outbox');

/** Resolve only requested capabilities, after application providers have selected them. */
export function createModuleServices(dependencies: AppDependencies): ModuleServices {
	return Object.freeze({
		get queue() {
			return dependencies.container.resolve(CORE_QUEUE_TOKEN);
		},
		get outbox() {
			return dependencies.container.resolve(APPLICATION_OUTBOX);
		},
		get views() {
			return dependencies.container.resolve(CORE_VIEW_RENDERER_TOKEN);
		},
	});
}
