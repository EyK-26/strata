import {
	CORE_EVENT_BUS_TOKEN,
	CORE_LOGGER_TOKEN,
	CORE_MAIL_TOKEN,
	CORE_QUEUE_TOKEN,
} from '@getstrata/core/contracts/serviceTokens';
import { createServiceToken, type ServiceToken } from '@getstrata/core/contracts/token';
import { CORE_VIEW_RENDERER_TOKEN } from '@getstrata/core/view/tokens';

import type { AppDependencies, ModuleServices } from './contracts';
import { routeUrls } from './router/registry';
import type { UrlFor } from './router/types';

export const APPLICATION_OUTBOX =
	createServiceToken<ModuleServices['outbox']>('application.outbox');

/** `url()` outside a request: resolve it in a job, a listener or a mailer. */
export const APPLICATION_URL = createServiceToken<UrlFor>('application.url');

/** One unit of database work under the application's access rules. */
export const APPLICATION_INVOKE =
	createServiceToken<import('./persistenceContracts').PersistenceInvocation>('application.invoke');

/** The frozen environment this boot was built from. */
export const APPLICATION_ENVIRONMENT =
	createServiceToken<Readonly<Record<string, string | undefined>>>('application.environment');

/** The registered `url`, which a test may replace, or the route names of `container`. */
export function applicationUrl(container: AppDependencies['container']): UrlFor {
	return container.has(APPLICATION_URL)
		? container.resolve(APPLICATION_URL)
		: routeUrls(() => container);
}

/** Resolve only requested capabilities, after application providers have selected them. */
export function createModuleServices(dependencies: AppDependencies): ModuleServices {
	return Object.freeze({
		get cache() {
			return dependencies.cache;
		},
		get events() {
			return dependencies.container.resolve(CORE_EVENT_BUS_TOKEN);
		},
		get logger() {
			return dependencies.container.resolve(CORE_LOGGER_TOKEN);
		},
		get mail() {
			return dependencies.container.resolve(CORE_MAIL_TOKEN);
		},
		get storage() {
			return dependencies.storage;
		},
		resolve: <T>(token: ServiceToken<T>) => dependencies.container.resolve(token),
		get queue() {
			return dependencies.container.resolve(CORE_QUEUE_TOKEN);
		},
		get outbox() {
			return dependencies.container.resolve(APPLICATION_OUTBOX);
		},
		get url() {
			return applicationUrl(dependencies.container);
		},
		get views() {
			return dependencies.container.resolve(CORE_VIEW_RENDERER_TOKEN);
		},
	});
}
