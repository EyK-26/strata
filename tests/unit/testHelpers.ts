import { afterEach } from 'bun:test';

import { CORE_AUTH_TOKEN } from '#bootstrap/config';
import type { AppDependencies } from '#bootstrap/contracts';
import type { HttpPersistenceOptions } from '#bootstrap/persistenceContracts';
import { createPersistenceInvocation } from '#bootstrap/persistenceInvocation';
import { AuthManager, GuestGuard } from '#core/auth/guard';
import { intendedUrlCookieOptionsFromEnvironment } from '#core/auth/intendedUrlCookie';
import {
	passwordConfirmCookieName,
	passwordConfirmTtlSeconds,
} from '#core/auth/passwordConfirmCookie';
import type { Application } from '#core/contracts/application';
import type { CacheLike } from '#core/contracts/cache';
import type { PersistenceInvocation } from '#core/contracts/persistence';
import { CORE_HTTP_THROTTLE_STORE_TOKEN } from '#core/contracts/serviceTokens';
import { createDatabaseBindings } from '#core/database/bindings';
import { cookieJarOptionsFromEnvironment } from '#core/http/cookieJar';
import { flashSessionOptionsFromEnvironment } from '#core/http/flashSession';
import { isProductionEnv } from '#core/runtime/appEnv';
import { requireConfiguredSecret } from '#core/runtime/appKeyPrefix';
import { createApplication } from '#core/runtime/application';
import { createStorageDriver, StorageManager } from '#core/storage/storage';

import { HTTP_PERSISTENCE_OPTIONS } from '../../src/bootstrap/httpPersistence';
import { resolveHttpResponsePolicy } from '../../src/bootstrap/httpResponsePolicy';
import type { ServiceContainer } from '../../src/core/contracts/container';
import { csrfOptionsFromEnvironment } from '../helpers/csrf';
import { UNOPENED_POSTGRES } from '../helpers/isolatedPostgres';
import { sharedThrottles } from '../helpers/sharedThrottles';

const defaultTestTenant = {
	id: 1,
	slug: 'acme',
	plan: 'free' as const,
	region: 'eu' as const,
};

function createMockCache(overrides: Partial<CacheLike> = {}): CacheLike {
	return {
		lock: async (_key, _leaseMs, work) => ({
			acquired: true,
			value: await work({ signal: new AbortController().signal, assertOwnership: async () => {} }),
		}),
		flexible: async (_key, _window, loader) => ({ value: await loader() }),
		get: async () => undefined,
		put: async () => undefined,
		forever: async () => undefined,
		remember: async (_key, callback) => callback(),
		forget: async () => true,
		flush: async () => undefined,
		tags: () => ({
			put: async () => undefined,
			forever: async () => undefined,
			remember: async (_key, callback) => callback(),
			flush: async () => undefined,
		}),
		getOrSet: async (_key, loader) => loader(),
		invalidate: async () => true,
		invalidateByPrefix: async () => undefined,
		clear: async () => undefined,
		size: async () => 0,
		...overrides,
	};
}

const dependencyOwners: Array<{
	application?: Application;
	start?: Promise<void>;
	cleanups: Array<() => void | Promise<void>>;
}> = [];

afterEach(async () => {
	const errors: unknown[] = [];

	for (const owner of dependencyOwners.splice(0).reverse()) {
		for (const cleanup of owner.cleanups.reverse()) {
			try {
				await cleanup();
			} catch (error) {
				errors.push(error);
			}
		}

		await owner.start?.catch(() => {});
		try {
			await owner.application?.stop();
		} catch (error) {
			errors.push(error);
		}
	}

	if (errors.length) {
		throw new AggregateError(errors, 'Test dependency cleanup failed.');
	}
});

/** Each test fixture owns a real lazy application; it never supplies ambient ORM authority. */
function createMockDependencies(
	container: ServiceContainer,
	cache: CacheLike = createMockCache(),
	storage: StorageManager = new StorageManager(
		createStorageDriver({ driver: 'local', rootDirectory: 'storage' }),
	),
	explicitInvoke?: PersistenceInvocation,
	http?: Partial<HttpPersistenceOptions>,
	emailVerificationRequired = true,
): AppDependencies & { container: ServiceContainer } {
	const owner: {
		application?: Application;
		start?: Promise<void>;
		cleanups: Array<() => void | Promise<void>>;
	} = { cleanups: [] };

	dependencyOwners.push(owner);

	if (!container.has(CORE_HTTP_THROTTLE_STORE_TOKEN)) {
		const throttles = sharedThrottles();

		container.set(CORE_HTTP_THROTTLE_STORE_TOKEN, throttles);
		owner.cleanups.push(() => throttles.close());
	}

	const invoke: PersistenceInvocation =
		explicitInvoke ??
		(async (envelope, work) => {
			if (!owner.application) {
				owner.application = createApplication({
					providers: [],
					services: createDatabaseBindings({
						main: UNOPENED_POSTGRES,
					}),
				});
				const application = owner.application;

				owner.start = application.start();
			}

			await owner.start;

			return createPersistenceInvocation(owner.application)(envelope, work);
		});

	if (!container.has(HTTP_PERSISTENCE_OPTIONS)) {
		const anonymous = new AuthManager(
			new GuestGuard({
				production: false,
				allowDevHeaders: false,
				abilities: { admin: [], member: [] },
			}),
		);

		const environment = Object.freeze({ ...process.env });

		const secret = (keys: readonly string[], fallback: string) =>
			keys.some((key) => environment[key]?.trim()) || !isProductionEnv(environment)
				? requireConfiguredSecret([...keys], fallback, environment)
				: undefined;

		const signatureSecret = secret(
			['SIGNED_URL_SECRET', 'SESSION_SECRET', 'OAUTH_STATE_SECRET'],
			'signed-url-secret',
		);

		const passwordSecret = secret(['SESSION_SECRET', 'OAUTH_STATE_SECRET'], 'session-secret');

		const options: HttpPersistenceOptions = {
			responsePolicy: resolveHttpResponsePolicy(environment),
			features: {
				emailVerificationRequired,
				viewsEnabled: environment.FRONTEND_MODE === 'react',
				etagEnabled: environment.FEATURE_ETAG !== 'false',
			},
			intendedUrl: intendedUrlCookieOptionsFromEnvironment(environment),
			cookies: cookieJarOptionsFromEnvironment(environment),
			...(passwordSecret ? { flash: flashSessionOptionsFromEnvironment(environment) } : {}),
			...(secret(['SESSION_SECRET', 'CSRF_SECRET'], 'csrf-secret')
				? { csrf: csrfOptionsFromEnvironment(environment) }
				: {}),
			...(signatureSecret ? { signatureSecret } : {}),
			...(passwordSecret
				? {
						passwordConfirmation: Object.freeze({
							secret: passwordSecret,
							cookieName: passwordConfirmCookieName(environment),
							ttlSeconds: passwordConfirmTtlSeconds(environment),
						}),
					}
				: {}),
			tenancy: 'none',
			production: false,
			allowTenantDevHeaders: false,
			metadata: () => ({
				authenticate: async (request) => {
					const manager = container.has(CORE_AUTH_TOKEN)
						? container.resolve(CORE_AUTH_TOKEN)
						: anonymous;

					return manager.authenticate(request);
				},
				memberships: async () => [],
				workspaceAbilities: () => [],
				tenant: async (id) => (id === defaultTestTenant.id ? defaultTestTenant : null),
			}),
		};

		container.set(HTTP_PERSISTENCE_OPTIONS, Object.freeze({ ...options, ...http }));
	}

	return { container, cache, storage, invoke };
}

function mockFetch(implementation: (...args: never[]) => unknown): typeof fetch {
	return implementation as unknown as typeof fetch;
}

export { createMockCache, createMockDependencies, defaultTestTenant, mockFetch };
