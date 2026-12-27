import { hkdfSync } from 'node:crypto';

import { type AuditExporter, createAuditExporter } from '#core/audit/exportAuditLogs';
import { establishedAuthReader } from '#core/auth/authReader';
import type { Policy } from '#core/auth/policy';
import { createTokenAbilityChecker } from '#core/auth/tokenAbilityChecker';
import { createCacheStore } from '#core/cache/createCacheStore';
import { CacheRepository } from '#core/cache/repository';
import { resolveEnv } from '#core/config/envSchema';
import type { PersistenceInvocation } from '#core/contracts/persistence';
import {
	CORE_FAILED_JOB_REPLAYER_TOKEN,
	CORE_HTTP_METRICS_TOKEN,
	CORE_HTTP_THROTTLE_STORE_TOKEN,
	CORE_HTTP_THROTTLES_TOKEN,
	CORE_JSON_RESPONSE_POLICY_TOKEN,
	FAILED_JOB_SERVICE_TOKEN,
	LOGGER_TOKEN,
	type SharedThrottleStore,
	STORAGE_TOKEN,
} from '#core/contracts/serviceTokens';
import {
	aliasService,
	resourceService,
	service,
	type ServiceDeclaration,
	valueService,
} from '#core/contracts/services';
import { createServiceToken, eraseServiceToken, type ServiceResolver } from '#core/contracts/token';
import type { ThrottleStore } from '#core/http/throttleMiddleware';
import { PrometheusRegistry } from '#core/metrics/prometheus';
import type { ApplicationQueue, JobContext } from '#core/queue/index';
import { createJobLock } from '#core/queue/jobLock';
import { JOB_LOCK_TOKEN, JOB_THROTTLE_TOKEN } from '#core/queue/jobMiddleware';
import { JobRegistry, QUEUE_JOB_REGISTRY_TOKEN } from '#core/queue/jobRegistry';
import { createProductionQueue } from '#core/queue/queueFactory';
import { createQueueHandoff } from '#core/queue/queueHandoff';
import { createSystemQueueServices, type QueueServices } from '#core/queue/queueServices';
import { appKeyPrefix, requireConfiguredSecret } from '#core/runtime/appKeyPrefix';
import { type FrontendMode, isViewsMode } from '#core/runtime/frontendMode';
import { createStorageDriver, type StorageDriver, StorageManager } from '#core/storage/storage';
import type { PublicTenancyOptions } from '#core/tenant/publicTenantHost';
import { resolveTenant } from '#core/tenant/resolveTenant';
import { readTenancyDriver } from '#core/tenant/tenancyConfig';
import { currentTenant } from '#core/tenant/tenantContext';

import { BILLING_TOKEN } from '../applicationTokens';
import type { AccountCapabilityFlags } from '../auth/accounts';
import {
	APPLICATION_SETTINGS,
	CACHE_TOKEN,
	CORE_ABILITY_CHECKER_TOKEN,
	CORE_AUTH_TOKEN,
	CORE_PUBLIC_TENANCY_TOKEN,
	QUEUE_TOKEN,
} from '../config';
import type { JobManifestEntry } from '../discovery';
import { createEventBindings } from '../events';
import { HTTP_PERSISTENCE_OPTIONS } from '../httpPersistence';
import { throttleStoreFactory } from '../httpThrottles';
import { createBillingService } from '../integrations/billingService';
import { withApplicationModelScope } from '../modelInvocation';
import type { HttpPersistenceOptions } from '../persistenceContracts';
import { registerDefaultJobs, registerJobs, SYSTEM_JOB_NAMES } from '../queue/defaultJobs';
import { createPrivilegedTenantResolver, type DatabaseTenantResolver } from '../tenantResolution';
import { createViewServices } from '../viewProvider';
import { APPLICATION_WEBHOOKS, OutboundWebhooks } from '../webhooks';

import type { AppDefinition, ApplicationAuthServices } from './compose';
import { type ApplicationServiceConfig, selectedCapabilities } from './configuration';

export { APPLICATION_WEBHOOKS } from '../webhooks';

import type { loadApplicationConfig } from './config';
import { httpOwnershipServices } from './httpOwnership';
import { type createApplicationLogging, loggingEnvSchema } from './logging';
import { createPolicyServices } from './policy';
import { createTracingServices } from './tracing';

const frameworkAbilityChecker = createTokenAbilityChecker();

const APPLICATION_CACHE = createServiceToken<CacheRepository>('application.cache');

export const APPLICATION_QUEUE = createServiceToken<ApplicationQueue>('application.queue');

export const APPLICATION_QUEUE_SERVICES = createServiceToken<QueueServices>(
	'application.queueServices',
);

export const APPLICATION_AUDIT_EXPORT = createServiceToken<AuditExporter>(
	'application.auditExporter',
);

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
 * only for the framework's system jobs.
 */
export function createApplicationQueueServices(
	invoke: PersistenceInvocation,
	options: Readonly<{
		operations: PersistenceInvocation;
		/** Under RLS, verifies the workspace a job was signed for at dispatch. */
		handoff?: import('#core/queue/queueHandoff').QueueHandoff;
		resolveTenant?: DatabaseTenantResolver;
		jobContext: Readonly<Required<Pick<JobContext, 'cache' | 'auditExport'>>>;
	}>,
): QueueServices {
	return createSystemQueueServices(invoke, {
		handoff: options.handoff,
		systemJobs: SYSTEM_JOB_NAMES,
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
	options: Readonly<{
		/** Every job the application, its modules and its integrations declare. */
		jobs?: readonly JobManifestEntry[];
		/** What a job resolves its services from. */
		services: ServiceResolver;
		resolveTenant?: DatabaseTenantResolver;
		operations?: PersistenceInvocation;
		/** Settings and logging already resolved from the same environment. */
		config: ApplicationServiceConfig;
		logging: ReturnType<typeof createApplicationLogging>;
		/** The application's storage driver; the configured local or S3 driver when absent. */
		storage?: StorageDriver;
		/** Which integrations `defineApplication` switched on. */
		billing?: boolean;
		plans?: Readonly<Record<string, string>>;
		webhooks?: boolean;
	}>,
): readonly ServiceDeclaration[] {
	env = Object.freeze({ ...env });
	readTenancyDriver(env);
	assertOperationsAuthority(env, invoke, options.operations);

	const operations = options.operations ?? invoke;

	const invokeJob = env.TENANCY_DRIVER === 'rls' ? invoke : withApplicationModelScope(invoke);

	const workspaceJobs = env.TENANCY_DRIVER === 'rls' ? workspaceQueueIdentity(env) : undefined;

	const { retryPolicy, runtime, storageConfig, cacheOptions, redisUrl } = options.config;

	const driver = retryPolicy.driver;

	resolveEnv(loggingEnvSchema, env);

	return Object.freeze([
		service(CORE_HTTP_METRICS_TOKEN, {
			lifetime: 'application',
			dependencies: [] as const,
			create: () => new PrometheusRegistry(),
		}),
		resourceService(LOGGER_TOKEN, {
			lifetime: 'application',
			dependencies: [] as const,
			create: () => {
				const { logging } = options;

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
		service(QUEUE_JOB_REGISTRY_TOKEN, { create: () => jobRegistry(options) }),
		service(QUEUE_TOKEN, {
			lifetime: 'application',
			dependencies: [APPLICATION_QUEUE] as const,
			create: (queue) => queue.capabilities.dispatcher,
		}),
		service(STORAGE_TOKEN, {
			lifetime: 'application',
			dependencies: [] as const,
			create: () =>
				new StorageManager(options.storage ?? createStorageDriver(storageConfig), {
					workspaceScoped: env.TENANCY_DRIVER === 'rls',
				}),
		}),
		valueService(
			BILLING_TOKEN,
			Object.freeze({
				...createBillingService({
					enabled: options.billing === true,
					rls: env.TENANCY_DRIVER === 'rls',
					plans: options.plans,
					invoke,
				}),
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
			dependencies: [CACHE_TOKEN, APPLICATION_AUDIT_EXPORT] as const,
			create: (cache, auditExport) =>
				createApplicationQueueServices(invokeJob, {
					operations,
					handoff: workspaceJobs?.handoff,
					resolveTenant: options.resolveTenant,
					jobContext: { cache, auditExport },
				}),
		}),
		valueService(APPLICATION_WEBHOOKS, new OutboundWebhooks(env, options.webhooks === true)),
		service(CACHE_TOKEN, {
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
		resourceService(JOB_LOCK_TOKEN, {
			lifetime: 'application',
			dependencies: [] as const,
			create: () => ({
				name: 'application.job-lock',
				open: () => ({
					ok: true,
					value: createJobLock({
						redisUrl,
						app: appKeyPrefix(env),
						commandTimeoutMs: runtime.commandTimeoutMs,
					}),
				}),
				close: (lock) => lock.close(),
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

function jobRegistry({
	jobs = [],
	services,
}: Readonly<{ jobs?: readonly JobManifestEntry[]; services: ServiceResolver }>): JobRegistry {
	const registry = new JobRegistry();

	registry.attachServices(services);
	registerDefaultJobs(registry);
	registerJobs(registry, jobs);

	return registry;
}

interface FrameworkServiceOptions<A extends ApplicationAuthServices> {
	readonly definition: AppDefinition<A>;
	/** Whether this boot answers HTTP. */
	readonly serving: boolean;
	readonly env: Readonly<Record<string, string | undefined>>;
	readonly frontend: FrontendMode;
	readonly auth: A;
	readonly appConfig: ReturnType<typeof loadApplicationConfig>;
	readonly publicTenancy: PublicTenancyOptions | undefined;
	readonly http: HttpPersistenceOptions;
	readonly responsePolicy: NonNullable<HttpPersistenceOptions['responsePolicy']>;
	readonly policies: ReadonlyMap<string, Policy>;
	/** The application's one resolver, under which its routes are named. */
	readonly services: ServiceResolver;
}

/** What the HTTP kernel, the pages and the policies of one application are made from. */
export function createFrameworkServices<A extends ApplicationAuthServices>({
	definition,
	serving,
	env,
	frontend,
	auth,
	appConfig,
	publicTenancy,
	http,
	responsePolicy,
	policies,
	services,
}: FrameworkServiceOptions<A>): readonly ServiceDeclaration[] {
	return [
		valueService(HTTP_PERSISTENCE_OPTIONS, http),
		valueService(APPLICATION_SETTINGS, createApplicationSettings(appConfig.appUrl, env)),
		// Cached route reads use this; FEATURE_ETAG=false turns their ETags off.
		valueService(
			CORE_JSON_RESPONSE_POLICY_TOKEN,
			Object.freeze({ etagEnabled: env.FEATURE_ETAG !== 'false' }),
		),
		...(publicTenancy ? [valueService(CORE_PUBLIC_TENANCY_TOKEN, publicTenancy)] : []),
		...(definition.throttles
			? [valueService(CORE_HTTP_THROTTLES_TOKEN, definition.throttles)]
			: []),
		service(eraseServiceToken(definition.auth.token), { create: () => auth }),
		valueService(CORE_AUTH_TOKEN, establishedAuthReader),
		valueService(CORE_ABILITY_CHECKER_TOKEN, frameworkAbilityChecker),
		aliasService(FAILED_JOB_SERVICE_TOKEN, APPLICATION_QUEUE_SERVICES),
		service(CORE_FAILED_JOB_REPLAYER_TOKEN, {
			dependencies: [APPLICATION_QUEUE],
			create: (queue) => queue.capabilities.failedJobs,
		}),
		...httpOwnershipServices,
		service(JOB_THROTTLE_TOKEN, {
			dependencies: [CORE_HTTP_THROTTLE_STORE_TOKEN],
			create: (store) => jobThrottle(store, services, responsePolicy),
		}),
		...createTracingServices({ env }),
		...createPolicyServices(env, policies),
		...(isViewsMode(frontend)
			? createViewServices({
					env,
					root: definition.root,
					serving,
					routes: services,
					shared: accountPageData(selectedCapabilities(env, definition.auth.capabilities)),
				})
			: []),
	];
}

/** The rate limits of jobs count in the HTTP throttle store, under the application's names. */
function jobThrottle(
	store: SharedThrottleStore,
	services: ServiceResolver,
	{ namespace, memoryThrottle }: NonNullable<HttpPersistenceOptions['responsePolicy']>,
): Pick<ThrottleStore, 'attempt'> {
	return Object.freeze({
		attempt: (key, attempt) =>
			store
				.resolve(throttleStoreFactory(services, memoryThrottle))
				.attempt(`${namespace}:${key}`, { ...attempt, scope: `${namespace}:${attempt.scope}` }),
	} satisfies Pick<ThrottleStore, 'attempt'>);
}

/** What routes and controllers read of the application's settings. */
export function createApplicationSettings(
	appUrl: string,
	env: Readonly<Record<string, string | undefined>>,
) {
	return Object.freeze({
		redisUrl: env.REDIS_URL ?? '',
		debug: env.APP_DEBUG === 'true',
		appUrl,
		...(env.CSRF_TARGET_ORIGIN !== undefined ? { csrfTargetOrigin: env.CSRF_TARGET_ORIGIN } : {}),
	});
}

/** What the account pages show: one set of pages renders every configuration. */
function accountPageData(capabilities: AccountCapabilityFlags | undefined) {
	return {
		registrationEnabled: capabilities?.registration === true,
		passkeysEnabled: capabilities?.passkeys === true,
	};
}
