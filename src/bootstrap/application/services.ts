import { hkdfSync } from 'node:crypto';
import { join, resolve } from 'node:path';

import { CORE_CACHE_TOKEN, CORE_QUEUE_TOKEN } from '@getstrata/bootstrap/config';
import { discoverJobs } from '@getstrata/bootstrap/discoverJobs';
import { createEventBindings, createEventsProvider } from '@getstrata/bootstrap/events';
import { registerDefaultJobs, SYSTEM_JOB_NAMES } from '@getstrata/bootstrap/queue/defaultJobs';
import { type AuditExporter, createAuditExporter } from '@getstrata/core/audit/exportAuditLogs';
import { establishedAuthReader } from '@getstrata/core/auth/authReader';
import { createTokenAbilityChecker } from '@getstrata/core/auth/tokenAbilityChecker';
import { createCacheStore } from '@getstrata/core/cache/createCacheStore';
import { CacheRepository } from '@getstrata/core/cache/repository';
import type { CacheLike } from '@getstrata/core/cache/tokens';
import { resolveEnv } from '@getstrata/core/config/envSchema';
import type { ServiceProvider } from '@getstrata/core/contracts/di';
import type { PersistenceInvocation } from '@getstrata/core/contracts/persistence';
import {
	CORE_FAILED_JOB_REPLAYER_TOKEN,
	CORE_HTTP_METRICS_TOKEN,
	CORE_JSON_RESPONSE_POLICY_TOKEN,
	CORE_LOGGER_TOKEN,
	CORE_STORAGE_TOKEN,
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
import type { ApplicationQueue, JobContext } from '@getstrata/core/queue';
import {
	createProductionQueue,
	createQueueHandoff,
	createSystemQueueServices,
	FAILED_JOB_SERVICE_TOKEN,
	type QueueServices,
} from '@getstrata/core/queue/createAppQueue';
import { JobRegistry, QUEUE_JOB_REGISTRY_TOKEN } from '@getstrata/core/queue/jobRegistry';
import {
	type QueueConfig,
	resolveQueueConfig,
	resolveQueueRuntimeConfig,
} from '@getstrata/core/queue/queueConfig';
import { isProductionEnv } from '@getstrata/core/runtime/appEnv';
import {
	apiPrefix,
	appKeyPrefix,
	requireConfiguredSecret,
} from '@getstrata/core/runtime/appKeyPrefix';
import { isViewsMode, parseFrontendMode } from '@getstrata/core/runtime/frontendMode';
import {
	createStorageDriver,
	resolveStorageConfig,
	type Storage,
	type StorageDriver,
	StorageManager,
} from '@getstrata/core/storage/storage';
import type { PublicTenancyOptions } from '@getstrata/core/tenant/publicTenantHost';
import { resolveTenant } from '@getstrata/core/tenant/resolveTenant';
import { readTenancyDriver } from '@getstrata/core/tenant/tenancyConfig';
import { currentTenant } from '@getstrata/core/tenant/tenantContext';

import type { AppDefinition, ApplicationAuthServices } from '../application';
import type { AccountCapabilityFlags } from '../auth/accounts';
import { cacheStoreOptionsFromEnvironment } from '../cacheStoreOptions';
import {
	APP_API_PREFIX_CONFIG_KEY,
	APP_PORT_CONFIG_KEY,
	CACHE_DRIVER_CONFIG_KEY,
	CACHE_MAX_ENTRIES_CONFIG_KEY,
	CACHE_TTL_MS_CONFIG_KEY,
	CORE_ABILITY_CHECKER_TOKEN,
	CORE_AUTH_TOKEN,
	CORE_CONFIG_TOKEN,
	CORE_PUBLIC_TENANCY_TOKEN,
	CSRF_TARGET_ORIGIN_CONFIG_KEY,
	DATABASE_URL_CONFIG_KEY,
	REDIS_URL_CONFIG_KEY,
} from '../config';
import { withApplicationModelScope } from '../modelInvocation';
import { createPrivilegedTenantResolver, type DatabaseTenantResolver } from '../tenantResolution';
import { createViewProvider } from '../viewProvider';
import { APPLICATION_WEBHOOKS, OutboundWebhooks } from '../webhooks';

import { selectedCapabilities } from './configuration';

export { APPLICATION_WEBHOOKS } from '../webhooks';

import { loadApplicationConfig, resolveApplicationPublicTenancy } from './config';
import { createApplicationLogging, loggingEnvSchema } from './logging';
import { createPolicyProvider } from './policy';
import { createTracingProvider } from './tracing';

/** What a boot checks route abilities against, unless the application binds its own checker. */
export const frameworkAbilityChecker = createTokenAbilityChecker();

const APPLICATION_CACHE = createServiceToken<CacheRepository>('application.cache');

export const APPLICATION_QUEUE = createServiceToken<ApplicationQueue>('application.queue');

export const APPLICATION_QUEUE_SERVICES = createServiceToken<QueueServices>(
	'application.queueServices',
);

export const APPLICATION_AUDIT_EXPORT = createServiceToken<AuditExporter>(
	'application.auditExporter',
);

export const APPLICATION_BILLING =
	createServiceToken<Readonly<{ enabled: boolean; stripeSecret: string }>>('application.billing');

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
	/** Unsigned jobs admitted in addition to the framework's own (SYSTEM_JOB_NAMES). */
	readonly systemJobs?: readonly string[];
}

/**
 * The one check of operations authority: RLS needs a separate operations invocation, and only
 * RLS may have one.
 */
function assertOperationsAuthority(
	env: Readonly<Record<string, string | undefined>>,
	invoke: PersistenceInvocation,
	operations: PersistenceInvocation | undefined,
): void {
	if (env.TENANCY_DRIVER === 'rls' && (!operations || operations === invoke)) {
		throw new TypeError('RLS application services require an isolated operations invocation.');
	}

	if (env.TENANCY_DRIVER !== 'rls' && (operations || env.OPERATIONS_DATABASE_URL?.trim())) {
		throw new TypeError('Operations database authority is only supported by RLS applications.');
	}
}

/** Audit export reads through the operations authority and honours the caller's cancellation. */
function createApplicationAuditExporter(
	env: Readonly<Record<string, string | undefined>>,
	operations: PersistenceInvocation,
): AuditExporter {
	return createAuditExporter({
		environment: env,
		runSql: (work, signal) =>
			operations(
				{ kind: 'command', actor: { kind: 'system', policy: 'audit.export' }, signal },
				({ database }) => database.transaction(work, { acquisitionSignal: signal }),
			),
	});
}

/**
 * Failed-job storage and attempt admission. With a handoff verifier, unsigned work is admitted
 * only for the framework's system jobs and the application's own allowlist.
 */
export function createApplicationQueueServices(
	invoke: PersistenceInvocation,
	options: Readonly<{
		operations: PersistenceInvocation;
		queueIdentity?: ApplicationQueueIdentity;
		resolveTenant?: DatabaseTenantResolver;
		jobContext: Readonly<Required<Pick<JobContext, 'cache' | 'auditExport'>>>;
	}>,
): QueueServices {
	return createSystemQueueServices(invoke, {
		handoff: options.queueIdentity?.handoff,
		systemJobs: [...SYSTEM_JOB_NAMES, ...(options.queueIdentity?.systemJobs ?? [])],
		invokeRecovery: options.operations,
		jobContext: options.jobContext,
		resolveTenant: createPrivilegedTenantResolver(
			options.operations,
			options.resolveTenant ?? resolveTenant,
		),
	});
}

// Sign application jobs at dispatch, before after-commit callbacks leave the
// caller's scope. The worker resolves the current workspace from the signed id.
// No request credential or stale user grant is transferred to a background job.
export function workspaceQueueIdentity(env: Readonly<Record<string, string | undefined>>) {
	const key = hkdfSync(
		'sha256',
		requireConfiguredSecret(['TOKEN_HASH_PEPPER'], 'queue-handoff', env),
		'strata.queue.v1',
		'workspace',
		32,
	);

	const handoff = createQueueHandoff({ key: new Uint8Array(key), audience: appKeyPrefix(env) });

	return {
		handoff,
		capture(name: string, payload: object) {
			if (SYSTEM_JOB_NAMES.includes(name)) {
				return undefined;
			}

			const tenant = currentTenant();

			return handoff.seal(name, payload, {
				actor: { kind: 'system', policy: 'queue.job' },
				...(tenant ? { tenant: { id: tenant.id } } : {}),
			});
		},
	};
}

export function createApplicationServices(
	env: Readonly<Record<string, string | undefined>>,
	invoke: PersistenceInvocation,
	root: string,
	options: Readonly<{
		queueIdentity?: ApplicationQueueIdentity;
		tenantScopedCache?: boolean;
		resolveTenant?: DatabaseTenantResolver;
		operations?: PersistenceInvocation;
		/** Settings already resolved from the same environment; resolved here when absent. */
		config?: ApplicationServiceConfig;
		logging?: ReturnType<typeof createApplicationLogging>;
		/** The application's storage driver; the configured local or S3 driver when absent. */
		storage?: StorageDriver;
		/** Which integrations `defineApp` switched on. */
		billing?: boolean;
		webhooks?: boolean;
	}> = {},
): readonly ServiceDeclaration[] {
	env = Object.freeze({ ...env });
	readTenancyDriver(env);
	assertOperationsAuthority(env, invoke, options.operations);

	const operations = options.operations ?? invoke;

	const invokeJob = env.TENANCY_DRIVER === 'rls' ? invoke : withApplicationModelScope(invoke);

	const workspaceJobs =
		env.TENANCY_DRIVER === 'rls' && !options.queueIdentity
			? workspaceQueueIdentity(env)
			: undefined;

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
			create: (queue) => queue.capabilities.dispatcher,
		}),
		service(CORE_STORAGE_TOKEN, {
			lifetime: 'application',
			dependencies: [] as const,
			create: () =>
				new StorageManager(options.storage ?? createStorageDriver(storageConfig), {
					workspaceScoped: env.TENANCY_DRIVER === 'rls',
				}),
		}),
		valueService(
			APPLICATION_BILLING,
			Object.freeze({
				enabled: options.billing === true,
				stripeSecret: env.STRIPE_WEBHOOK_SECRET?.trim() ?? '',
			}),
		),
		service(APPLICATION_AUDIT_EXPORT, {
			lifetime: 'application',
			dependencies: [] as const,
			create: () => createApplicationAuditExporter(env, operations),
		}),
		service(APPLICATION_QUEUE_SERVICES, {
			lifetime: 'application',
			dependencies: [CORE_CACHE_TOKEN, APPLICATION_AUDIT_EXPORT] as const,
			create: (cache, auditExport) =>
				createApplicationQueueServices(invokeJob, {
					operations,
					queueIdentity: options.queueIdentity ?? workspaceJobs,
					resolveTenant: options.resolveTenant,
					jobContext: { cache, auditExport },
				}),
		}),
		valueService(APPLICATION_WEBHOOKS, new OutboundWebhooks(env, options.webhooks === true)),
		service(CORE_CACHE_TOKEN, {
			dependencies: [APPLICATION_CACHE] as const,
			create: (cache) => cache,
		}),
		resourceService(APPLICATION_CACHE, {
			lifetime: 'application',
			dependencies: [] as const,
			create: () => ({
				name: 'application.cache',
				open: () => ({ ok: true, value: new CacheRepository(createCacheStore(cacheOptions)) }),
				close: (cache) => cache.close(),
			}),
		}),
		resourceService(APPLICATION_QUEUE, {
			lifetime: 'application',
			dependencies: [APPLICATION_QUEUE_SERVICES, QUEUE_JOB_REGISTRY_TOKEN] as const,
			create: (services, registry) => ({
				name: 'application.queue',
				open: () => ({
					ok: true,
					value: createProductionQueue(driver, {
						captureIdentity: workspaceJobs?.capture,
						redisUrl,
						failedJobs: services,
						registry,
						retryPolicy,
						runtime,
					}),
				}),
				close: (queue) => queue.close(),
			}),
		}),
	]);
}

interface ApplicationProviderOptions<A extends ApplicationAuthServices> {
	definition: AppDefinition<A>;
	moduleJobs?: readonly import('../discoverJobs').JobManifestEntry[];
	env: Readonly<Record<string, string | undefined>>;
	auth: A;
	cache: CacheLike;
	/** The framework queue's capabilities; its dispatcher is bound to CORE_QUEUE_TOKEN. */
	queue: ApplicationQueue['capabilities'];
	queueServices: QueueServices;
	events: import('@getstrata/core/events').EventDispatcher;
	billing: Readonly<{ enabled: boolean; stripeSecret: string }>;
	webhooks: OutboundWebhooks;
	storage: Storage;
	registry: JobRegistry;
	appConfig?: ReturnType<typeof loadApplicationConfig>;
	publicTenancy?: PublicTenancyOptions;
	serviceConfig?: ApplicationServiceConfig;
	logger?: LogWriter;
}

export function createApplicationProviders<A extends ApplicationAuthServices>({
	definition,
	moduleJobs = [],
	env,
	auth,
	cache,
	queue,
	queueServices,
	events,
	billing,
	webhooks,
	storage,
	registry,
	appConfig = loadApplicationConfig(env),
	publicTenancy,
	serviceConfig,
	logger = appLogger,
}: ApplicationProviderOptions<A>): readonly ServiceProvider[] {
	env = Object.freeze({ ...env });

	return Object.freeze([
		{
			name: 'application.logging',
			register({ container }) {
				container.set(CORE_LOGGER_TOKEN, logger);
			},
		},
		createApplicationConfigProvider(appConfig, env, publicTenancy, serviceConfig),
		{
			name: 'application.billingConfig',
			register({ container }) {
				container.set(APPLICATION_BILLING, billing);
			},
		},
		{
			name: 'application.webhookConfig',
			register({ container }) {
				container.set(APPLICATION_WEBHOOKS, webhooks);
			},
		},
		createTracingProvider({ env }),
		{
			name: 'application.cache',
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
			name: 'application.queue',
			async register({ container }) {
				container.set(CORE_QUEUE_TOKEN, queue.dispatcher);
				container.set(CORE_FAILED_JOB_REPLAYER_TOKEN, queue.failedJobs);
				container.set(FAILED_JOB_SERVICE_TOKEN, queueServices);
				container.set(QUEUE_JOB_REGISTRY_TOKEN, registry);
				// Jobs resolve application services from this container, never a copy of it.
				registry.attachServices(container);
				registerDefaultJobs(registry);
				await discoverJobs(registry, {
					directory: join(definition.root, 'src/jobs'),
					manifest: definition.discovery?.jobs,
				});

				if (moduleJobs.length > 0) {
					await discoverJobs(registry, { manifest: moduleJobs });
				}
			},
		},
		{
			name: 'application.auth',
			register({ container }) {
				container.set(definition.auth.token, auth);
				container.set(CORE_AUTH_TOKEN, establishedAuthReader);
				container.set(CORE_ABILITY_CHECKER_TOKEN, frameworkAbilityChecker);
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
										abilities: user.abilities ?? [],
									}
								: null;
						},
						extra: {
							appName: env.APP_NAME?.trim() || 'Strata',
							...accountPageData(selectedCapabilities(env, definition.auth.capabilities)),
						},
					},
				}),
		createPolicyProvider(env),
		createEventsProvider(events),
	]);
}

/** What the account pages show: one set of pages renders every configuration. */
function accountPageData(capabilities: AccountCapabilityFlags | undefined) {
	return {
		registrationEnabled: capabilities?.registration === true,
		passkeysEnabled: capabilities?.passkeys === true,
		mfaAvailable: capabilities?.mfa === true,
	};
}

/** The application publishes the settings it built its resources from. */
function applicationConfigValues({
	source,
	app,
	cache,
	queue,
}: {
	source: Readonly<Record<string, string | undefined>>;
	app: ReturnType<typeof loadApplicationConfig>;
	cache: ReturnType<typeof cacheStoreOptionsFromEnvironment>;
	queue: Pick<QueueConfig, 'driver'>;
}) {
	return Object.freeze({
		[DATABASE_URL_CONFIG_KEY]: app.databaseUrl,
		[APP_PORT_CONFIG_KEY]: app.port,
		[CACHE_TTL_MS_CONFIG_KEY]: cache.ttlMs,
		[CACHE_MAX_ENTRIES_CONFIG_KEY]: cache.maxEntries,
		[CACHE_DRIVER_CONFIG_KEY]: cache.driver,
		[REDIS_URL_CONFIG_KEY]: source.REDIS_URL ?? '',
		'logging.level': app.logLevel,
		'app.debug': source.APP_DEBUG === 'true',
		'app.url': app.appUrl,
		[APP_API_PREFIX_CONFIG_KEY]: apiPrefix(source),
		'queue.driver': queue.driver,
		...(source.CSRF_TARGET_ORIGIN !== undefined
			? { [CSRF_TARGET_ORIGIN_CONFIG_KEY]: source.CSRF_TARGET_ORIGIN }
			: {}),
	});
}

export function createApplicationConfigProvider(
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

	const values = applicationConfigValues({ source: env, app: appConfig, cache, queue });

	// Cached route reads use this; FEATURE_ETAG=false turns their ETags off.
	const jsonResponsePolicy = Object.freeze({ etagEnabled: env.FEATURE_ETAG !== 'false' });

	return {
		name: 'application.config',
		register({ container, config }) {
			container.set(CORE_CONFIG_TOKEN, config);
			container.set(CORE_JSON_RESPONSE_POLICY_TOKEN, jsonResponsePolicy);

			const tenantHosts =
				publicTenancy ?? resolveApplicationPublicTenancy(appConfig.appUrl, isProductionEnv(env));

			if (tenantHosts) {
				container.set(CORE_PUBLIC_TENANCY_TOKEN, tenantHosts);
			}

			for (const [key, value] of Object.entries(values)) {
				config.set(key, value);
			}
		},
	};
}
