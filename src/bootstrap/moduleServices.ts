import { CACHE_TOKEN } from '#core/cache/tokens';
import {
	EVENTS_TOKEN,
	LOGGER_TOKEN,
	MAIL_TOKEN,
	NOTIFICATIONS_TOKEN,
	QUEUE_TOKEN,
	STORAGE_TOKEN,
} from '#core/contracts/serviceTokens';
import { createServiceToken, type ServiceToken } from '#core/contracts/token';

import {
	BILLING_TOKEN,
	LINKS_TOKEN,
	OUTBOX_TOKEN,
	URL_TOKEN,
	WORKSPACES_TOKEN,
} from './applicationTokens';
import type { AppDependencies, ModuleServices } from './contracts';
import { routeUrls } from './router/registry';
import type { UrlFor } from './router/types';
import { absoluteUrls, signedUrls } from './signedLinks';

/** One unit of database work under the application's access rules. */
export const APPLICATION_INVOKE =
	createServiceToken<import('./persistenceContracts').PersistenceInvocation>('application.invoke');

/** The registered `url`, which a test may replace, or the route names of `container`. */
export function applicationUrl(container: AppDependencies['container']): UrlFor {
	return container.has(URL_TOKEN) ? container.resolve(URL_TOKEN) : routeUrls(() => container);
}

/** `services` over one way of resolving tokens; each member resolves when it is read. */
export function servicesOver(
	resolve: <T>(token: ServiceToken<T>) => T,
	local: Readonly<{
		cache: () => ModuleServices['cache'];
		storage: () => ModuleServices['storage'];
		url: () => UrlFor;
	}> = {
		cache: () => resolve(CACHE_TOKEN),
		storage: () => resolve(STORAGE_TOKEN),
		url: () => resolve(URL_TOKEN),
	},
): ModuleServices {
	return Object.freeze({
		get cache() {
			return local.cache();
		},
		get events() {
			return resolve(EVENTS_TOKEN);
		},
		get logger() {
			return resolve(LOGGER_TOKEN);
		},
		get mail() {
			return resolve(MAIL_TOKEN);
		},
		get notifications() {
			return resolve(NOTIFICATIONS_TOKEN);
		},
		get storage() {
			return local.storage();
		},
		resolve,
		get queue() {
			return resolve(QUEUE_TOKEN);
		},
		get outbox() {
			return resolve(OUTBOX_TOKEN);
		},
		get url() {
			return absoluteUrls({ url: local.url() }, resolve(LINKS_TOKEN));
		},
		get signedUrl() {
			return signedUrls({ url: local.url() }, resolve(LINKS_TOKEN));
		},
		get workspaces() {
			return resolve(WORKSPACES_TOKEN);
		},
		get billing() {
			return resolve(BILLING_TOKEN);
		},
	});
}

/** Resolve only requested capabilities, after application providers have selected them. */
export function createModuleServices(dependencies: AppDependencies): ModuleServices {
	return servicesOver(<T>(token: ServiceToken<T>) => dependencies.container.resolve(token), {
		cache: () => dependencies.cache,
		storage: () => dependencies.storage,
		url: () => applicationUrl(dependencies.container),
	});
}
