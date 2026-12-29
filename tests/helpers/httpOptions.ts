import { APPLICATION_SETTINGS } from '#bootstrap/config';
import { HTTP_PERSISTENCE_OPTIONS } from '#bootstrap/httpPersistence';
import { type HttpResponsePolicy, resolveHttpResponsePolicy } from '#bootstrap/httpResponsePolicy';
import type { HttpPersistenceOptions } from '#bootstrap/persistenceContracts';
import {
	CORE_HTTP_METRICS_TOKEN,
	CORE_HTTP_THROTTLE_STORE_TOKEN,
	LOGGER_TOKEN,
} from '#core/contracts/serviceTokens';
import { appLogger } from '#core/logging/logger';
import { PrometheusRegistry } from '#core/metrics/prometheus';

import type { ServiceContainer } from '../../src/core/contracts/container';

import { runtimeSettings } from './runtimeSettings';
import { sharedThrottles } from './sharedThrottles';

export interface HttpOptionChanges extends Partial<
	Omit<HttpPersistenceOptions, 'features' | 'responsePolicy'>
> {
	readonly features?: Partial<HttpPersistenceOptions['features']>;
	readonly responsePolicy?: Partial<HttpResponsePolicy>;
}

/** Options as complete as an application's: a JSON API with sessions and tokens for anyone. */
export function httpOptions({
	features,
	responsePolicy,
	...changes
}: HttpOptionChanges = {}): HttpPersistenceOptions {
	return Object.freeze({
		workspaces: false,
		production: false,
		allowWorkspaceDevHeaders: false,
		metadata: () => ({
			authenticate: async () => ({ status: 'absent' as const, user: null, credentialSource: null }),
			memberships: async () => [],
			workspaceAbilities: () => [],
			workspace: async () => null,
		}),
		...changes,
		features: {
			emailVerificationRequired: false,
			viewsEnabled: false,
			etagEnabled: true,
			sessionEnabled: true,
			tokenEnabled: true,
			basicEnabled: false,
			...features,
		},
		responsePolicy: {
			...resolveHttpResponsePolicy({ APP_ENV: changes.production ? 'production' : 'testing' }),
			...responsePolicy,
		},
	});
}

/** Everything a kernel reads of its application, except what the test has set itself. */
export function bindHttpOptions(container: ServiceContainer, changes?: HttpOptionChanges) {
	const options = httpOptions(changes);

	container.set(HTTP_PERSISTENCE_OPTIONS, options);

	if (!container.has(APPLICATION_SETTINGS)) {
		container.set(APPLICATION_SETTINGS, runtimeSettings());
	}

	if (!container.has(LOGGER_TOKEN)) {
		container.set(LOGGER_TOKEN, appLogger);
	}

	if (!container.has(CORE_HTTP_METRICS_TOKEN)) {
		container.set(CORE_HTTP_METRICS_TOKEN, new PrometheusRegistry());
	}

	if (!container.has(CORE_HTTP_THROTTLE_STORE_TOKEN)) {
		container.set(CORE_HTTP_THROTTLE_STORE_TOKEN, sharedThrottles());
	}

	return options;
}
