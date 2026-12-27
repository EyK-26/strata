/** The request limits of one HTTP kernel. All of them count in the application's store. */

import {
	assertMemoryThrottleStoreOptions,
	createMemoryThrottleStore,
} from '#core/http/memoryThrottleMiddleware';
import { createRedisThrottleStore } from '#core/http/redisThrottleStore';
import {
	createScimThrottleMiddleware,
	type ScimThrottleOptions,
} from '#core/http/scimThrottleMiddleware';
import {
	type ApplicationThrottles,
	assertThrottlePolicy,
	createCredentialAdmission,
	createThrottleAdmission,
	type CredentialAdmission,
	routeThrottleKeyPrefix,
	type ThrottleAdmission,
	type ThrottlePolicy,
	type ThrottleStore,
	throttleUnavailableResponse,
	validateThrottles,
} from '#core/http/throttleMiddleware';

import {
	APPLICATION_SETTINGS,
	CORE_HTTP_THROTTLE_STORE_TOKEN,
	CORE_HTTP_THROTTLES_TOKEN,
} from './config';
import type { AppDependencies } from './contracts';
import type { resolveHttpResponseSettings } from './httpResponseComposition';

type ResponsePolicy = ReturnType<typeof resolveHttpResponseSettings>['responsePolicy'];

/** How the application's throttle store is opened: in Redis when the settings name one. */
export function throttleStoreFactory(
	container: AppDependencies['container'],
	memory: Parameters<typeof createMemoryThrottleStore>[0],
): () => ThrottleStore {
	const redisUrl = container.has(APPLICATION_SETTINGS)
		? container.resolve(APPLICATION_SETTINGS).redisUrl.trim()
		: '';

	return () =>
		redisUrl ? createRedisThrottleStore({ redisUrl }) : createMemoryThrottleStore(memory);
}

export function createHttpThrottles(
	container: AppDependencies['container'],
	policy: ResponsePolicy,
) {
	/** A kernel without configuration has no API limit. */
	const configured = container.has(APPLICATION_SETTINGS);

	const apiPolicy = { maxAttempts: policy.rateLimitPerMinute, decaySeconds: 60 };

	// A throttle misconfiguration fails here, at boot, not on the first request.
	assertThrottlePolicy(policy.loginRateLimit);

	if (configured) {
		assertThrottlePolicy(apiPolicy);
		assertMemoryThrottleStoreOptions(policy.memoryThrottle);
	}

	let disposed = false;

	let opened: ThrottleStore | undefined;

	/** A store of this kernel's own, when it runs outside an application that has one. */
	let owned: ThrottleStore | undefined;

	let settings: ApplicationThrottles | undefined;

	let apiLimit: ThrottleAdmission | undefined;

	let credentialLimit: CredentialAdmission | undefined;

	const assertOpen = () => {
		if (disposed) {
			throw new Error('HTTP kernel is disposed.');
		}
	};

	const store = (): ThrottleStore => {
		assertOpen();

		if (opened) {
			return opened;
		}

		const create = throttleStoreFactory(container, policy.memoryThrottle);

		if (container.has(CORE_HTTP_THROTTLE_STORE_TOKEN)) {
			opened = container.resolve(CORE_HTTP_THROTTLE_STORE_TOKEN).resolve(create);
		} else {
			owned = create();
			opened = owned;
		}

		return opened;
	};

	const closed = () => disposed;

	const counted = (limit: ThrottlePolicy) =>
		createThrottleAdmission(store(), { ...limit, namespace: policy.namespace }, closed);

	/** One validated, frozen snapshot of the application's settings serves every route. */
	const declared = (): ApplicationThrottles => {
		settings ??= container.has(CORE_HTTP_THROTTLES_TOKEN)
			? validateThrottles(container.resolve(CORE_HTTP_THROTTLES_TOKEN))
			: Object.freeze({});

		return settings;
	};

	/** Set up on the first request that needs it; a failure refuses that request. */
	const api: ThrottleAdmission | undefined = configured
		? (request) => {
				try {
					apiLimit ??= counted({
						...apiPolicy,
						overflow: true,
						quotaPolicy: declared().api?.quota,
					});
				} catch {
					return throttleUnavailableResponse();
				}

				return apiLimit(request);
			}
		: undefined;

	/** The registration limit of the account routes. */
	const register = (): ThrottleAdmission =>
		counted({ ...policy.registerRateLimit, keyPrefix: 'register-throttle:' });

	return Object.freeze({
		/** The limit of every API route without one of its own. */
		api: () => api,

		register,

		/** A route's named limit, resolved when the route is declared. */
		named(name: string): ThrottleAdmission {
			if (name === 'register') {
				return register();
			}

			const throttles = declared();

			const setting = Object.hasOwn(throttles, name) ? throttles[name] : undefined;

			if (!setting || !('maxAttempts' in setting)) {
				throw new TypeError(
					`Unknown route throttle "${name}". Declare it in the throttles of defineApplication.`,
				);
			}

			// A request counts before sign-in, so anonymous addresses can fill the limit's buckets.
			return counted({
				maxAttempts: setting.maxAttempts,
				decaySeconds: setting.decaySeconds,
				keyPrefix: routeThrottleKeyPrefix(name),
				overflow: true,
			});
		},

		async credential(...args: Parameters<CredentialAdmission>): Promise<Response | undefined> {
			if (disposed) {
				return throttleUnavailableResponse();
			}

			try {
				credentialLimit ??= createCredentialAdmission(store(), {
					...policy.loginRateLimit,
					namespace: policy.namespace,
				});

				const refusal = await credentialLimit(...args);

				return disposed ? throttleUnavailableResponse() : refusal;
			} catch {
				return throttleUnavailableResponse();
			}
		},

		/** The SCIM routes count before their token is looked up, so this limit is a middleware. */
		scim(
			options: Pick<
				ScimThrottleOptions,
				'namespace' | 'resolveTenant' | 'maxAttempts' | 'decaySeconds'
			>,
		) {
			return createScimThrottleMiddleware({ ...options, store: store(), closed });
		},

		dispose(): void {
			disposed = true;
			owned?.dispose();
			owned = undefined;
		},
	});
}

export type HttpThrottles = ReturnType<typeof createHttpThrottles>;
