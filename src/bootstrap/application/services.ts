import { join, resolve } from 'node:path';

import { CORE_CACHE_TOKEN, CORE_QUEUE_TOKEN } from '@getstrata/bootstrap/config';
import { discoverJobs } from '@getstrata/bootstrap/discoverJobs';
import { createEventBindings, createEventsProvider } from '@getstrata/bootstrap/providers/events';
import { registerDefaultJobs } from '@getstrata/bootstrap/queue/defaultJobs';
import { type AuditExporter, createAuditExporter } from '@getstrata/core/audit/exportAuditLogs';
import { establishedAuthReader } from '@getstrata/core/auth/authReader';
import { createTokenAbilityChecker } from '@getstrata/core/auth/tokenAbilityChecker';
import { createCacheStore } from '@getstrata/core/cache/createCacheStore';
import { CacheRepository } from '@getstrata/core/cache/repository';
import { resolveEnv } from '@getstrata/core/config/envSchema';
import type { ServiceProvider } from '@getstrata/core/contracts/di';
import {
	CORE_HTTP_METRICS_TOKEN,
	CORE_LOGGER_TOKEN,
} from '@getstrata/core/contracts/serviceTokens';
import {
	resourceService,
	service,
	type ServiceDeclaration,
	valueService,
} from '@getstrata/core/contracts/services';
import { createServiceToken } from '@getstrata/core/contracts/token';
import { appLogger, type LogWriter } from '@getstrata/core/logging/logger';
import { PrometheusRegistry } from '@getstrata/core/metrics/prometheus';
import type { Queue, QueueDispatcher } from '@getstrata/core/queue';
import {
	createProductionQueue,
	createSystemQueueServices,
	FAILED_JOB_SERVICE_TOKEN,
	type QueueServices,
} from '@getstrata/core/queue/createAppQueue';
import { JobRegistry, QUEUE_JOB_REGISTRY_TOKEN } from '@getstrata/core/queue/jobRegistry';
import { resolveQueueConfig, resolveQueueRuntimeConfig } from '@getstrata/core/queue/queueConfig';
import { isProductionEnv } from '@getstrata/core/runtime/appEnv';
import { apiPrefix } from '@getstrata/core/runtime/appKeyPrefix';
import { isViewsMode, parseFrontendMode } from '@getstrata/core/runtime/frontendMode';
import {
	createStorageDriver,
	resolveStorageConfig,
	StorageManager,
} from '@getstrata/core/storage/storage';
import type { PublicTenancyOptions } from '@getstrata/core/tenant/publicTenantHost';
import { resolveTenant } from '@getstrata/core/tenant/resolveTenant';
import { readTenancyDriver } from '@getstrata/core/tenant/tenancyConfig';

import type { AppDefinition, ApplicationAuthServices } from '../application';
import { cacheStoreOptionsFromEnvironment } from '../cacheStoreOptions';
import {
	APP_API_PREFIX_CONFIG_KEY,
	APP_PORT_CONFIG_KEY,
	CORE_ABILITY_CHECKER_TOKEN,
	CORE_AUTH_TOKEN,
	CORE_CONFIG_TOKEN,
	CORE_PUBLIC_TENANCY_TOKEN,
	CSRF_TARGET_ORIGIN_CONFIG_KEY,
	DATABASE_URL_CONFIG_KEY,
	REDIS_URL_CONFIG_KEY,
} from '../config';
import { createPolicyProvider } from '../providers/policy';
import { createTracingProvider } from '../providers/tracing';
import { createViewProvider } from '../providers/view';
import { createPrivilegedTenantResolver, type DatabaseTenantResolver } from '../tenantResolution';

import { loadApplicationConfig, resolveApplicationPublicTenancy } from './config';
import { createApplicationLogging, loggingEnvSchema } from './logging';

export const APPLICATION_STORAGE = createServiceToken<StorageManager>('starter.storage');

export const APPLICATION_CACHE = createServiceToken<CacheRepository>('starter.cache');

export const APPLICATION_QUEUE = createServiceToken<Queue>('starter.queue');

export const APPLICATION_QUEUE_SERVICES =
	createServiceToken<QueueServices>('starter.queueServices');

export const APPLICATION_AUDIT_EXPORT = createServiceToken<AuditExporter>('starter.auditExporter');

export const APPLICATION_BILLING =
	createServiceToken<Readonly<{ enabled: boolean; stripeSecret: string }>>(
		'starter.billing.options',
	);

export const APPLICATION_WEBHOOKS =
	createServiceToken<Readonly<{ allowPrivate: boolean; signatureHeader: string }>>(
		'starter.webhook.options',
	);

/** The settings the application services are built from, resolved once per boot. */
export type ApplicationServiceConfig = Readonly<{
	retryPolicy: ReturnType<typeof resolveQueueConfig>;
	runtime: ReturnType<typeof resolveQueueRuntimeConfig>;
	storageConfig: ReturnType<typeof resolveStorageConfig>;
	cacheOptions: ReturnType<typeof cacheStoreOptionsFromEnvironment>;
	redisUrl: string | undefined;
}>;

/**
 * Resolves every deterministic service setting, so an invalid or incomplete one fails before
 * the application provisions or migrates anything. The services are then built from this.
 */
export function resolveApplicationServiceConfig(
	env: Readonly<Record<string, string | undefined>>,
	root: string,
	options: Readonly<{ tenantScopedCache?: boolean }> = {},
): ApplicationServiceConfig {
	const retryPolicy = resolveQueueConfig(env);

	if (retryPolicy.driver === 'redis' && !env.REDIS_URL) {
		throw new Error('QUEUE_DRIVER="redis" requires REDIS_URL to be set.');
	}

	const storagePath = env.STORAGE_PATH ?? 'storage';

	return Object.freeze({
		retryPolicy,
		runtime: resolveQueueRuntimeConfig(env),
		storageConfig: resolveStorageConfig({
			...env,
			STORAGE_PATH: storagePath.trim() ? resolve(root, storagePath) : storagePath,
		}),
		cacheOptions: cacheStoreOptionsFromEnvironment(env, {
			tenantScoped: options.tenantScopedCache,
		}),
		redisUrl: env.REDIS_URL,
	});
}

export interface ApplicationQueueIdentity {
	readonly handoff: import('@getstrata/core/queue/createAppQueue').QueueHandoff;
	readonly systemJobs?: readonly string[];
}

export function createApplicationServices(
	env: Readonly<Record<string, string | undefined>>,
	invoke: import('@getstrata/core/contracts/persistence').PersistenceInvocation,
	root: string,
	options: Readonly<{
		queueIdentity?: ApplicationQueueIdentity;
		tenantScopedCache?: boolean;
		resolveTenant?: DatabaseTenantResolver;
		operations?: import('@getstrata/core/contracts/persistence').PersistenceInvocation;
		/** Settings already resolved from the same environment; resolved here when absent. */
		config?: ApplicationServiceConfig;
		logging?: ReturnType<typeof createApplicationLogging>;
	}> = {},
): readonly ServiceDeclaration[] {
	env = Object.freeze({ ...env });
	readTenancyDriver(env);

	if (env.TENANCY_DRIVER === 'rls' && (!options.operations || options.operations === invoke)) {
		throw new TypeError('RLS application services require an isolated operations invocation.');
	}

	if (env.TENANCY_DRIVER !== 'rls' && (options.operations || env.OPERATIONS_DATABASE_URL?.trim())) {
		throw new TypeError('Operations database authority is only supported by RLS applications.');
	}

	const operations = options.operations ?? invoke;

	const { retryPolicy, runtime, storageConfig, cacheOptions, redisUrl } =
		options.config ?? resolveApplicationServiceConfig(env, root, options);

	const driver = retryPolicy.driver;

	resolveEnv(loggingEnvSchema, env);

	return Object.freeze([
		service(CORE_HTTP_METRICS_TOKEN, {
			lifetime: 'application',
			dependencies: [] as const,
			create: () => new PrometheusRegistry(),
		}),
		resourceService(CORE_LOGGER_TOKEN, {
			lifetime: 'application',
			dependencies: [] as const,
			create: () => {
				const logging = options.logging ?? createApplicationLogging(env);

				return {
					name: 'application.logging',
					open: () => {
						logging.sink.start();

						return { ok: true, value: logging.logger };
					},
					flush: () => logging.sink.flush(),
					close: () => logging.sink.close(),
				};
			},
		}),
		...createEventBindings(),
		valueService(QUEUE_JOB_REGISTRY_TOKEN, new JobRegistry()),
		service(CORE_QUEUE_TOKEN, {
			lifetime: 'application',
			dependencies: [APPLICATION_QUEUE] as const,
			create: (queue) => Object.freeze({ dispatch: queue.dispatch.bind(queue) }),
		}),
		service(APPLICATION_STORAGE, {
			lifetime: 'application',
			dependencies: [] as const,
			create: () => new StorageManager(createStorageDriver(storageConfig)),
		}),
		valueService(
			APPLICATION_BILLING,
			Object.freeze({
				enabled: env.FEATURE_BILLING === 'true',
				stripeSecret: env.STRIPE_WEBHOOK_SECRET?.trim() ?? '',
			}),
		),
		service(APPLICATION_AUDIT_EXPORT, {
			lifetime: 'application',
			dependencies: [] as const,
			create: () =>
				createAuditExporter({
					environment: env,
					runSql: (work, signal) =>
						operations(
							{ kind: 'command', actor: { kind: 'system', policy: 'audit.export' }, signal },
							({ database }) => database.transaction(work, { acquisitionSignal: signal }),
						),
				}),
		}),
		service(APPLICATION_QUEUE_SERVICES, {
			lifetime: 'application',
			dependencies: [APPLICATION_CACHE, APPLICATION_AUDIT_EXPORT] as const,
			create: (cache, auditExport) =>
				createSystemQueueServices(invoke, {
					handoff: options.queueIdentity?.handoff,
					systemJobs: options.queueIdentity?.systemJobs,
					invokeRecovery: operations,
					jobContext: { cache, auditExport },
					resolveTenant: createPrivilegedTenantResolver(
						operations,
						options.resolveTenant ?? resolveTenant,
					),
				}),
		}),
		valueService(
			APPLICATION_WEBHOOKS,
			Object.freeze({
				allowPrivate: !isProductionEnv(env) && env.WEBHOOK_ALLOW_PRIVATE === 'true',
				signatureHeader:
					env.WEBHOOK_SIGNATURE_HEADER?.trim() ||
					`x-${env.APP_KEY_PREFIX?.trim() || 'strata'}-signature`,
			}),
		),
		resourceService(APPLICATION_CACHE, {
			lifetime: 'application',
			dependencies: [] as const,
			create: () => ({
				name: 'starter.cache',
				open: () => ({ ok: true, value: new CacheRepository(createCacheStore(cacheOptions)) }),
				close: (cache) => cache.close(),
			}),
		}),
		resourceService(APPLICATION_QUEUE, {
			lifetime: 'application',
			dependencies: [APPLICATION_QUEUE_SERVICES, QUEUE_JOB_REGISTRY_TOKEN] as const,
			create: (services, registry) => ({
				name: 'starter.queue',
				open: () => ({
					ok: true,
					value: createProductionQueue(driver, {
						redisUrl,
						failedJobs: services,
						registry,
						retryPolicy,
						runtime,
					}),
				}),
				close: (queue) => queue.close?.(),
			}),
		}),
	]);
}

export function createApplicationProviders<A extends ApplicationAuthServices>(
	definition: AppDefinition<A>,
	env: Readonly<Record<string, string | undefined>>,
	auth: A,
	cache: CacheRepository,
	dispatchQueue: QueueDispatcher,
	queueServices: QueueServices,
	events: import('@getstrata/core/events').EventBus,
	billing: Readonly<{ enabled: boolean; stripeSecret: string }>,
	storage: StorageManager,
	registry: JobRegistry,
	appConfig: ReturnType<typeof loadApplicationConfig> = loadApplicationConfig(env),
	publicTenancy?: PublicTenancyOptions,
	serviceConfig?: ApplicationServiceConfig,
	logger: LogWriter = appLogger,
): readonly ServiceProvider[] {
	env = Object.freeze({ ...env });

	return Object.freeze([
		{
			name: 'application.logging',
			register({ container }) {
				container.set(CORE_LOGGER_TOKEN, logger);
			},
		},
		createConfigProvider(appConfig, env, publicTenancy, serviceConfig),
		{
			name: 'starter.billing-config',
			register({ container }) {
				container.set(APPLICATION_BILLING, billing);
			},
		},
		createTracingProvider({ env }),
		{
			name: 'starter.cache',
			register({ container, dependencies }) {
				container.set(CORE_CACHE_TOKEN, cache);
				dependencies.cache = cache;
			},
		},
		{
			name: 'application.storage',
			register({ dependencies }) {
				dependencies.storage = storage;
			},
		},
		{
			name: 'starter.queue',
			async register({ container }) {
				container.set(CORE_QUEUE_TOKEN, dispatchQueue);
				container.set(FAILED_JOB_SERVICE_TOKEN, queueServices);
				container.set(QUEUE_JOB_REGISTRY_TOKEN, registry);
				registerDefaultJobs(registry);
				await discoverJobs(registry, {
					directory: join(definition.root, 'src/jobs'),
					manifest: definition.discovery?.jobs,
				});
			},
		},
		{
			name: 'application.auth',
			register({ container }) {
				container.set(definition.auth.token, auth);
				container.set(CORE_AUTH_TOKEN, establishedAuthReader);
				container.set(CORE_ABILITY_CHECKER_TOKEN, createTokenAbilityChecker());
			},
		},
		definition.createViewProvider
			? definition.createViewProvider(env)
			: createViewProvider({
					env,
					enabled: isViewsMode(parseFrontendMode(env.FRONTEND_MODE ?? definition.frontend)),
					renderPage: definition.renderPage,
					data: {
						userKey: 'currentUser',
						loadUser: async (_container, request) => {
							const user = await establishedAuthReader.user(request);

							return user
								? {
										id: Number(user.id),
										name: user.name ?? '',
										email: user.email ?? '',
										role: user.role ?? 'member',
									}
								: null;
						},
						extra: {
							appName: env.APP_NAME?.trim() || 'Strata',
							registrationEnabled: env.FEATURE_REGISTRATION === 'true',
							oidcLogin:
								env.FEATURE_OAUTH === 'true' &&
								Boolean(env.OIDC_CLIENT_ID?.trim() && env.OIDC_CLIENT_SECRET?.trim()),
						},
					},
				}),
		createPolicyProvider(env),
		createEventsProvider(events),
	]);
}

export function createConfigProvider(
	appConfig: ReturnType<typeof loadApplicationConfig>,
	env: Readonly<Record<string, string | undefined>>,
	publicTenancy?: PublicTenancyOptions,
	settings?: Pick<ApplicationServiceConfig, 'cacheOptions' | 'retryPolicy'>,
): ServiceProvider {
	env = Object.freeze({ ...env });
	appConfig = Object.freeze({ ...appConfig });

	// Publish the same resolved settings that constructed the stores. Standalone callers
	// resolve during declaration as well, before provider registration can acquire resources.
	const cache = settings?.cacheOptions ?? cacheStoreOptionsFromEnvironment(env);

	const queue = settings?.retryPolicy ?? resolveQueueConfig(env);

	const values = Object.freeze({
		'cache.driver': cache.driver,
		'cache.ttlMs': cache.ttlMs,
		'cache.maxEntries': cache.maxEntries,
		'queue.driver': queue.driver,
	});

	return {
		name: 'application.config',
		register({ container, config }) {
			container.set(CORE_CONFIG_TOKEN, config);

			if (env.CSRF_TARGET_ORIGIN !== undefined) {
				config.set(CSRF_TARGET_ORIGIN_CONFIG_KEY, env.CSRF_TARGET_ORIGIN);
			}

			const tenantHosts =
				publicTenancy ?? resolveApplicationPublicTenancy(appConfig.appUrl, isProductionEnv(env));

			if (tenantHosts) {
				container.set(CORE_PUBLIC_TENANCY_TOKEN, tenantHosts);
			}

			config.set(DATABASE_URL_CONFIG_KEY, appConfig.databaseUrl);
			config.set(APP_PORT_CONFIG_KEY, appConfig.port);
			config.set(APP_API_PREFIX_CONFIG_KEY, apiPrefix(env));
			config.set(REDIS_URL_CONFIG_KEY, env.REDIS_URL ?? '');
			config.set('logging.level', appConfig.logLevel);
			config.set('app.url', appConfig.appUrl);
			config.set('app.debug', env.APP_DEBUG === 'true');
			for (const [key, value] of Object.entries(values)) {
				config.set(key, value);
			}
		},
	};
}
