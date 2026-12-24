import { join, resolve } from 'node:path';

import {
	createPasswordResetDispatcher,
	createTenantRunner,
	type PasswordResetDispatcher,
	passwordResetMaxPending,
	type TenantRunner,
} from '@getstrata/bootstrap/auth/accountWorkflows';
import type { AppRouteMap, ServiceProvider } from '@getstrata/bootstrap/contracts';
import {
	createDatabaseReadinessBindings,
	createTenantSchemaCheck,
	migrationInventoryCheck,
} from '@getstrata/bootstrap/databaseReadiness';
import type { JobManifestEntry } from '@getstrata/bootstrap/discoverJobs';
import {
	discoverListeners,
	type ListenerDeclarations,
} from '@getstrata/bootstrap/discoverListeners';
import { createModuleDiscovery } from '@getstrata/bootstrap/discoverModules';
import {
	createHealthProbeBindings,
	HEALTH_PROBES_TOKEN,
	type HealthProbeRuntime,
} from '@getstrata/bootstrap/health';
import { createModelCacheInvalidationEffects } from '@getstrata/bootstrap/listeners/invalidateCacheOnModelWrite';
import {
	createMetricsRuntime,
	type MetricsRuntimeOptions,
} from '@getstrata/bootstrap/metricsRoutes';
import { getRouteInventory } from '@getstrata/bootstrap/routePlan';
import type { NativeServerOptions } from '@getstrata/bootstrap/web/server';
import type { AuditExporter } from '@getstrata/core/audit/exportAuditLogs';
import { apiTokenScheme } from '@getstrata/core/auth/guard';
import { definePolicies, type Policy } from '@getstrata/core/auth/policy';
import { createScimAuthenticator } from '@getstrata/core/auth/scimAuthMiddleware';
import { clearSessionCookie, sessionBrowserCookieName } from '@getstrata/core/auth/sessionCookie';
import { composeEnvSchemas, type EnvSchema } from '@getstrata/core/config/envSchema';
import type { Application, ProviderDefinition } from '@getstrata/core/contracts/application';
import { createDeferredServices } from '@getstrata/core/contracts/container';
import type { AppRouteDeclarations } from '@getstrata/core/contracts/di';
import type { PersistenceInvocation, SelectedSession } from '@getstrata/core/contracts/persistence';
import {
	CORE_ABILITY_CHECKER_TOKEN,
	CORE_CACHE_TOKEN,
	CORE_EVENT_BUS_TOKEN,
	CORE_FAILED_JOB_REPLAYER_TOKEN,
	CORE_HTTP_METRICS_TOKEN,
	CORE_LOGGER_TOKEN,
	CORE_MAIL_TOKEN,
	CORE_POLICY_REGISTRY_TOKEN,
	CORE_QUEUE_TOKEN,
	CORE_STORAGE_TOKEN,
} from '@getstrata/core/contracts/serviceTokens';
import {
	isServiceDeclaration,
	service,
	type ServiceDeclaration,
} from '@getstrata/core/contracts/services';
import {
	createServiceToken,
	eraseServiceToken,
	type ServiceToken,
	serviceTokenName,
} from '@getstrata/core/contracts/token';
import { createDatabaseBindings } from '@getstrata/core/database/bindings';
import type { DatabaseDefinition } from '@getstrata/core/database/bindings';
import { isModelClass, modelTable } from '@getstrata/core/database/model';
import { createOwnedReadOnlyObservation } from '@getstrata/core/database/ownedReadOnlyObservation';
import type { DatabaseConnectionOptions, DatabaseSession } from '@getstrata/core/database/session';
import { DATABASE_POOL_METRICS_TOKEN } from '@getstrata/core/database/tokens';
import type { DurableListener } from '@getstrata/core/events/outbox';
import {
	createSqlOutboxBindings,
	type OutboxWorkerTransport,
	type SqlOutbox,
} from '@getstrata/core/events/outbox';
import { csrfTokenOptionsFromEnvironment } from '@getstrata/core/http/csrfToken';
import { currentRequestMeta } from '@getstrata/core/http/requestMetaContext';
import { runWithLogger } from '@getstrata/core/logging/logger';
import type { MailDriver, MailSender } from '@getstrata/core/mail/mailer';
import type {
	ApplicationQueue,
	FailedJobReplayer,
	QueueCapabilities,
	QueueDispatcher,
} from '@getstrata/core/queue';
import type { QueueServices } from '@getstrata/core/queue/createAppQueue';
import { type JobRegistry, QUEUE_JOB_REGISTRY_TOKEN } from '@getstrata/core/queue/jobRegistry';
import type { QueueWorkerTransport } from '@getstrata/core/queue/queueWorkerTransport';
import { defineProvider, normalizeExecutionEnvelope } from '@getstrata/core/runtime/application';
import { type FrontendMode, isViewsMode } from '@getstrata/core/runtime/frontendMode';
import { type AuthEventLogger, AuthEvents } from '@getstrata/core/security/securityEvents';
import type { PostgresRuntimeGrants } from '@getstrata/core/tenant/enableTenantRls';
import type { PublicTenancyOptions } from '@getstrata/core/tenant/publicTenantHost';
import { resolveTenant } from '@getstrata/core/tenant/resolveTenant';
import type { TenantContext } from '@getstrata/core/tenant/tenantContext';
import type { PageRenderer } from '@getstrata/core/view';
import type { Server } from 'bun';

import {
	createWorkspace,
	provisionInitialAdmin,
	resetAccountMfa,
	rotateAccountEncryption,
} from './accountCommands';
import type { InitialAdminInput } from './accountCommands';
import { createBootAuth } from './application/authentication';
import {
	type loadApplicationConfig,
	resolveApplicationPublicTenancy,
	snapshotPublicTenancy,
} from './application/config';
import {
	resolveBootConfiguration,
	resolveBootEnvironment,
	unmetCapabilities,
} from './application/configuration';
import { createApplicationContext, type InitializedAppContext } from './application/context';
import {
	type ApplicationDriverFactories,
	createApplicationDriverProvider,
	resolveApplicationDrivers,
} from './application/drivers';
import { createHttpAssembly } from './application/http';
import { type ApplicationLoggingOptions, createApplicationLogging } from './application/logging';
import { bootProfile } from './application/profiles';
import {
	APPLICATION_AUDIT_EXPORT,
	APPLICATION_BILLING,
	APPLICATION_QUEUE,
	APPLICATION_QUEUE_SERVICES,
	APPLICATION_WEBHOOKS,
	type ApplicationQueueIdentity,
	createApplicationProviders,
	createApplicationServices,
	frameworkAbilityChecker,
} from './application/services';
import type { AccountDirectoryDefinition } from './auth/accountDirectory';
import type {
	AccountCapabilityFlags,
	AccountConfig,
	AccountServices,
	SwitchedConfig,
} from './auth/accounts';
import {
	type AuthDefinition,
	composeDefinedAccounts,
	isAuthDefinition,
} from './auth/definedAccounts';
import type { MetadataAuthOptions } from './auth/metadataAuthManager';
import { bootRefusal } from './bootRefusal';
import { buildModuleRoutes } from './buildModuleRoutes';
import type { AppModule, ModuleServices } from './contracts';
import { frameworkEnvSchema } from './env';
import type { IntegrationSelection } from './integrations/compose';
import { composeIntegrations } from './integrations/compose';
import type { ModuleAdminGrants, ModuleWorkspaceGrants } from './membershipService';
import { composeMigrationCommands, type MigrationCommands } from './migrationCommands';
import { assertGrantedAbilities, composeModuleModels } from './moduleComposition';
import {
	APPLICATION_ENVIRONMENT,
	APPLICATION_INVOKE,
	APPLICATION_OUTBOX,
	APPLICATION_URL,
	createModuleServices,
} from './moduleServices';
import { assertOperationsDatabase, operationsTenantAccessSql } from './operationsDatabase';
import type {
	ApplicationHttpExtensions,
	HttpPersistenceOptions,
	MetadataPorts,
} from './persistenceContracts';
import { createPersistenceInvocation } from './persistenceInvocation';
import { assertRedisServerVersion } from './redisServerVersion';
import { routeUrls } from './router/registry';
import type { UrlFor } from './router/types';
import type { ApplicationSchedule } from './schedule';
import { createPrivilegedTenantResolver } from './tenantResolution';
import { selectedTestDatabase } from './testDatabase';
import { createTestFixtures, type TestFixtures } from './testing/fixtures';

export interface BootstrapOptions {
	/** Enable fixture tools and optionally capture mail in an explicitly selected test database. */
	testing?: {
		readonly mail?: MailDriver;
		/** Replace a registered service by its token. */
		readonly services?: readonly ServiceDeclaration[];
	};
	/** Per-boot bounded logging; external sink closure requires closeSink: true. */
	logging?: ApplicationLoggingOptions;
	/** Complete environment input for this boot. Defaults to process.env. */
	environment?: Readonly<Record<string, string | undefined>>;
	/** Schema changes are explicit in every environment. Defaults to false. */
	migrate?: boolean;
	transports?: readonly import('@getstrata/core/contracts/application').TransportDefinition[];
	providers?: readonly ProviderDefinition[];
	services?: readonly ServiceDeclaration[];
	persistence?: Pick<
		import('@getstrata/core/database/bindings').DatabaseDefinition,
		'models' | 'modelEffects'
	>;
	/** Which transports the boot starts and which fields it returns; defaults to command. */
	mode?: BootMode;
	server?: {
		port?: number;
		native?: NativeServerOptions;
		requestDeadlineMs?: number | false;
		idleConnectionGraceMs?: number | false;
	};
	onConstructed?: (application: Application) => undefined;
	/** Optional structured sink for this application's authentication events. */
	authEventLogger?: AuthEventLogger;
	runtimeMetrics?: Omit<MetricsRuntimeOptions, 'failedJobs' | 'outbox'> & {
		failedJobs?: Omit<NonNullable<MetricsRuntimeOptions['failedJobs']>, 'observeReadOnly'>;
		outbox?: Omit<NonNullable<MetricsRuntimeOptions['outbox']>, 'observeReadOnly'>;
	};
}

export type BootMode = 'http' | 'command' | 'worker' | 'outbox-worker';

// Only declarations and resolved, non-sensitive settings go into the offline inventory.
// Never forward an environment, credential, policy object, model constructor or event payload.
export interface ApplicationInspection {
	readonly policies: readonly string[];
	readonly events: readonly string[];
	readonly models: readonly {
		name: string;
		table: string;
		primaryKey: string;
		columns: readonly string[];
	}[];
	readonly config: {
		readonly production: boolean;
		readonly frontend: FrontendMode;
		readonly tenancy: 'rls' | 'none';
		readonly cache: string;
		readonly queue: string;
		readonly mail: string;
		readonly storage: string;
		readonly logLevel: string;
		readonly port: number;
	};
}

function applicationInspection(
	models: NonNullable<DatabaseDefinition['models']>,
	policies: Set<string>,
	listeners: readonly ListenerDeclarations[],
	durableListeners: readonly DurableListener[],
	config: ApplicationInspection['config'],
): ApplicationInspection {
	return {
		config,
		models: models.map((model) => {
			const {
				name: table,
				primaryKey,
				columns,
			} = isModelClass(model) ? modelTable(model) : model.table;

			return {
				name: String(Object.getOwnPropertyDescriptor(model, 'name')?.value),
				table,
				primaryKey,
				columns,
			};
		}),
		policies: [...policies].sort(),
		events: [
			...listeners.flatMap(({ services }) => services.map(({ token }) => serviceTokenName(token))),
			...durableListeners.map(({ event, name }) => `${event} -> ${name} (outbox)`),
		].sort(),
	};
}

/** What every boot returns, whatever its mode. */
export interface BootstrappedAppFields {
	application: Application;
	/** Present only when this boot explicitly enables testing on an isolated test database. */
	readonly testFixtures?: TestFixtures;
	auditExport: AuditExporter;
	invoke: PersistenceInvocation;
	readonly outbox: Readonly<Pick<SqlOutbox, 'publish'>>;
	context: InitializedAppContext;
	routes: AppRouteMap;
	/** The URL of a named route, for jobs, listeners, commands and mail. */
	readonly url: UrlFor;
	config: ReturnType<typeof loadApplicationConfig>;
	queue: QueueDispatcher;
	/**
	 * What the configured queue can do; an absent capability is `undefined`. `dispatcher` is
	 * `queue`. `controller` (job IDs, deadlines and cancellation) works on the application's own
	 * queue keys, the ones `queue:work` consumes, and exists only with QUEUE_DRIVER=redis.
	 * `failedJobs` replays recorded failures through `queue`: a replacement bound to
	 * CORE_QUEUE_TOKEN has it only if it also binds CORE_FAILED_JOB_REPLAYER_TOKEN.
	 */
	readonly queueCapabilities: QueueCapabilities;
	queueServices: import('@getstrata/core/queue/createAppQueue').QueueServices;
	registry: JobRegistry;
}

/** The fields only one mode carries; on every other mode they are absent. */
type ModeOnlyField = 'server' | 'worker' | 'outboxWorker' | 'outboxOperations' | 'operations';

type AbsentExcept<K extends ModeOnlyField> = {
	readonly [P in Exclude<ModeOnlyField, K>]?: undefined;
};

/** `mode: 'http'` (`createAppServer`): the server is listening once the boot resolves. */
export interface HttpBootstrappedApp extends BootstrappedAppFields, AbsentExcept<'server'> {
	readonly mode: 'http';
	readonly server: Server<unknown>;
}

/** `mode: 'command'`, the default: operator surfaces, and no transport of its own. */
export interface CommandBootstrappedApp
	extends BootstrappedAppFields, AbsentExcept<'outboxOperations' | 'operations'> {
	readonly mode: 'command';
	/** The settings and packages a selected capability lacks: an HTTP boot would refuse with this message. */
	readonly unmetCapabilities: string | undefined;
	/** Every registered model: the application's, its modules' and those of the boot options. */
	readonly models: NonNullable<DatabaseDefinition['models']>;
	/** The schedules declared by this application's modules, in module order. */
	readonly moduleSchedules: readonly ((schedule: ApplicationSchedule) => void)[];
	/** What commands and schedules are given. */
	readonly services: ModuleServices;
	/** Failed delivery inspection and replay. */
	readonly outboxOperations: OutboxCommandOperations;
	/** The separately validated operations authority; present only with one (RLS). */
	readonly operations?: PersistenceInvocation;
}

/** `mode: 'worker'` (`queue:work`): the Redis worker transport is acquired, not yet polling. */
export interface WorkerBootstrappedApp extends BootstrappedAppFields, AbsentExcept<'worker'> {
	readonly mode: 'worker';
	readonly worker: QueueWorkerTransport;
}

/** `mode: 'outbox-worker'` (`outbox:work`): the outbox transport is acquired, not yet polling. */
export interface OutboxWorkerBootstrappedApp
	extends BootstrappedAppFields, AbsentExcept<'outboxWorker'> {
	readonly mode: 'outbox-worker';
	readonly outboxWorker: OutboxWorkerTransport;
}

/** A booted application; narrow it by `mode` to reach that mode's own fields. */
export type BootstrappedApp =
	| HttpBootstrappedApp
	| CommandBootstrappedApp
	| WorkerBootstrappedApp
	| OutboxWorkerBootstrappedApp;

/** Boot options that select `mode`. */
export type BootOptionsFor<M extends BootMode> = BootstrapOptions & { readonly mode: M };

/** Boot options of a command boot, the mode an omitted `mode` selects. */
export type CommandBootOptions = BootstrapOptions & { readonly mode?: 'command' };

/** The result of a boot in `mode`; a union when the mode is known only as a union. */
export type BootstrappedAppFor<M extends BootMode> = Extract<BootstrappedApp, { readonly mode: M }>;

/** Application-owned choices. Pools, transports and lifecycle assembly stay in the package. */
export interface ApplicationAuthServices {
	readonly metadata: HttpPersistenceOptions['metadata'];
	/** Every ability a role can hold, where the account services can list them. */
	readonly grantedAbilities?: readonly string[];
	readonly config: {
		readonly signatureSecret: string;
		readonly sessionEnabled?: boolean;
		readonly tokenEnabled?: boolean;
		readonly jwtEnabled?: boolean;
		readonly basicEnabled?: boolean;
		readonly sessionCookie: { readonly cookieName: string; readonly production: boolean };
		readonly scimTenantForToken?: (token: string) => number | null;
		/** `false` when accounts need no verified address. */
		readonly emailVerification?: boolean;
		readonly passwordConfirmation: NonNullable<HttpPersistenceOptions['passwordConfirmation']>;
	};
}

export type ApplicationAuthOptions = Omit<
	MetadataAuthOptions,
	'mechanisms' | 'sessionGuard' | 'mfaSecrets'
> & {
	readonly environment: Readonly<Record<string, string | undefined>>;
	readonly sessionSecret?: string;
	readonly signatureSecret?: string;
	readonly resolveTenant?: MetadataPorts['tenant'];
	readonly dispatchPasswordReset: PasswordResetDispatcher;
	/** Runs account work in a workspace once the request's transaction has ended. */
	readonly runInTenant: TenantRunner;
	/** The application's mail sender, also bound to `CORE_MAIL_TOKEN`. */
	readonly mail: MailSender;
	/**
	 * The workspace grants the application's modules declare. `createAccountServices` adds them
	 * to the configuration's workspace grants; a custom factory must do the same or refuse them.
	 */
	readonly moduleWorkspaceGrants?: ModuleWorkspaceGrants;
	readonly managerAbilities?: readonly string[];
	/**
	 * The modules' platform `admin` grants, by module. `createAccountServices` refuses them when
	 * the application uses workspace grants, where no request carries the platform role's grants.
	 */
	readonly moduleAdminGrants?: ModuleAdminGrants;
	/** Set on boots that serve no HTTP: a provider with missing settings is left unconnected. */
	readonly deferProviderSettings?: boolean;
};

export type PublicTenancyFactory = (options: {
	readonly environment: Readonly<Record<string, string | undefined>>;
	/** HTTP lookups inherit request cancellation alongside any caller-supplied signal. */
	readonly invoke: PersistenceInvocation;
}) => PublicTenancyOptions | undefined;

export type OutboxCommandOperations = Readonly<
	Pick<SqlOutbox, 'listFailed' | 'replay' | 'pruneCompleted'>
>;

export type OutboxOperations = Readonly<Pick<SqlOutbox, 'getDelivery' | 'replay'>>;

export interface AppDefinition<A extends ApplicationAuthServices>
	extends ApplicationDriverFactories, IntegrationSelection {
	readonly root: string;
	/** Opt into signed principal jobs. Only explicitly named system jobs may omit the signature. */
	readonly queueIdentity?: ApplicationQueueIdentity;
	readonly database: (
		env: Readonly<Record<string, string | undefined>>,
	) => DatabaseConnectionOptions;
	readonly auth: {
		/** The token alone determines the services type; `create` must return a value of that type. */
		readonly create: (options: ApplicationAuthOptions) => NoInfer<A>;
		readonly token: ServiceToken<A>;
		/** Explicitly omit cookie support for an API without browser sessions. */
		readonly session?: boolean;
		readonly roleAbilities?: MetadataAuthOptions['roleAbilities'];
		/** HTTP Authorization scheme for opaque API tokens; defaults to Bearer. */
		readonly apiTokenScheme?: string;
		/**
		 * The account directory of the users table. With it, `defineApp` returns the
		 * `accountCommands` behind `strata auth:provision-admin` and `strata encryption:rotate`.
		 */
		readonly accounts?: AccountDirectoryDefinition;
		/**
		 * The `initial_admin_provisioning` claim table exists, so `accountCommands` can provision
		 * the first administrator. Leave it off when the application lacks email verification or
		 * MFA: an administrator must complete both.
		 */
		readonly initialAdmin?: boolean;
		/** SCIM is selected without tenancy, so the migrations must write its tables. */
		readonly scimSchema?: boolean;
		/** A route signs links and requires a configured signing key in production. */
		readonly signedUrls?: boolean;
		/** What the services turn on: preflight requires each capability's settings. */
		readonly capabilities?:
			| AccountCapabilityFlags
			| ((environment: Readonly<Record<string, string | undefined>>) => AccountCapabilityFlags);
	};
	readonly models: NonNullable<DatabaseDefinition['models']>;
	/** Application policies share the authorization gate with module policies. */
	readonly policies?: Readonly<Record<string, Policy>>;
	/** Disable generated model-cache effects when the application owns cache invalidation. */
	readonly automaticModelCacheInvalidation?: boolean;
	/**
	 * Partition the application cache by the active tenant. Defaults to true when tenancy is
	 * enabled and false for `tenancy: 'none'`. Disable only when the application already
	 * qualifies every cache key and tag by tenant.
	 */
	readonly tenantScopedCache?: boolean;
	/**
	 * Where the migrations live and, under RLS, the runtime role's privileges on the
	 * application's own tables. `directory` is relative to `root`; it defaults to
	 * `src/db/migrations`, which may be absent in an application without file migrations.
	 */
	readonly migrations?: {
		readonly directory?: string;
		readonly runtimeGrants?: PostgresRuntimeGrants;
		readonly initializeLocalWorkspace?: boolean;
	};
	/**
	 * Replaces the step that applies pending migrations, at boot and in `strata migrate`.
	 * Omitted, the migrations in `migrations.directory` are applied.
	 */
	readonly migrate?: (
		environment?: Readonly<Record<string, string | undefined>>,
	) => Promise<void> | Promise<number>;
	readonly ensureDatabase?: (options: {
		provision: boolean;
		/** A built-in migration will reconcile local operations grants on the resulting schema. */
		beforeMigration?: boolean;
		environment?: Readonly<Record<string, string | undefined>>;
		runtimeGrants?: PostgresRuntimeGrants;
	}) => Promise<unknown>;
	readonly routes?: (
		dependencies: import('./contracts').AppDependencies,
		modules: readonly AppModule[],
		options: { frontend: FrontendMode },
	) => AppRouteDeclarations;
	readonly outbox: {
		readonly listeners: readonly DurableListener[];
		readonly maxAttempts?: number;
		readonly retryDelayMs?: number;
		/** Registered only for command boots. */
		readonly operationsToken?: ServiceToken<OutboxOperations>;
	};
	readonly tenancy: 'none' | 'rls';
	readonly publicTenancy?: PublicTenancyOptions;
	/** Supply per-boot public tenancy, falling back to the static options when omitted. */
	readonly createPublicTenancy?: PublicTenancyFactory;
	/** Use the built-in active-only tenant lookup and require operations SELECT on tenant.status. */
	readonly activeTenantsOnly?: boolean;
	/** Resolve application tenant metadata for SCIM and durable delivery. */
	readonly resolveTenant?: (database: SelectedSession, id: number) => Promise<TenantContext | null>;
	readonly frontend: FrontendMode;
	readonly http?: ApplicationHttpExtensions;
	/** Render a page using the application's server-side component registry. */
	readonly renderPage?: PageRenderer;
	/** Replace the default view provider using the frozen environment for this boot. */
	readonly createViewProvider?: (
		environment: Readonly<Record<string, string | undefined>>,
	) => ServiceProvider;

	readonly metrics?: boolean;
	readonly health?: (
		database: import('@getstrata/core/database/session').DatabaseSession,
	) => Promise<boolean>;
	readonly modulesDirectory?: string;
	/** Explicit lists skip directory discovery, including when a list is empty. */
	readonly discovery?: Readonly<{
		modules?: readonly AppModule[];
		/** Explicit package modules augment either the local directory or manifest. */
		packages?: readonly AppModule[];
		/** Omit these child directory names before loading any module code. */
		excludeModules?: readonly string[];
		jobs?: readonly JobManifestEntry[];
		listeners?: readonly ListenerDeclarations[];
	}>;
	readonly defaults?: Readonly<Record<string, string | undefined>>;
	/** Additional application settings validated by preflight and by boot. */
	readonly environmentSchema?: EnvSchema;
	/**
	 * The application's own services. Every boot mode registers them, and their tokens resolve
	 * from routes, jobs, listeners, commands and schedules.
	 */
	readonly providers?: readonly ServiceDeclaration[];
	/** Assemble app context providers per boot, before route factories and transports. */
	readonly createContextProviders?: (
		environment: Readonly<Record<string, string | undefined>>,
	) => readonly ServiceProvider[];
}

/** The auth configuration with what the application itself decides. */
type WithApplicationSettings<D> = D & {
	readonly serverViews: boolean;
	readonly tenantTable: boolean;
};

type DefinedAccountServices<D> =
	WithApplicationSettings<D> extends SwitchedConfig
		? AccountServices<WithApplicationSettings<D>>
		: AccountServices<AccountConfig>;

export type DefinedAccountsAppDefinition = Omit<
	AppDefinition<AccountServices<AccountConfig>>,
	'auth' | 'models'
> & {
	readonly auth: AuthDefinition;
	/** The application's own models; the users and account models are registered for it. */
	readonly models?: AppDefinition<AccountServices<AccountConfig>>['models'];
};

function hasDefinedAccounts(
	input: DefinedAccountsAppDefinition | AppDefinition<ApplicationAuthServices>,
): input is DefinedAccountsAppDefinition {
	return isAuthDefinition(input.auth);
}

export function defineApp<D extends object>(
	input: DefinedAccountsAppDefinition & { readonly auth: D },
): ReturnType<typeof composeApplication<AccountServices<AccountConfig>>> & {
	/** The account directory `defineApp` built from the auth configuration. */
	readonly accounts: AccountDirectoryDefinition;
	/** Resolves the account services, typed by what the auth configuration selects. */
	readonly accountServices: ServiceToken<DefinedAccountServices<D>>;
};

export function defineApp<A extends ApplicationAuthServices>(
	input: AppDefinition<A>,
): ReturnType<typeof composeApplication<A>>;

export function defineApp(
	input: DefinedAccountsAppDefinition | AppDefinition<ApplicationAuthServices>,
) {
	if (!hasDefinedAccounts(input)) {
		return composeApplication(input);
	}

	const accounts = composeDefinedAccounts(input.auth, input);

	const composed = composeApplication({
		...input,
		auth: accounts.auth,
		models: accounts.models(input.models ?? []),
		routes: accounts.routes(input.routes ?? buildApplicationRoutes),
	});

	return Object.freeze({
		...composed,
		accounts: accounts.auth.accounts,
		accountServices: accounts.auth.token,
	});
}

function composeApplication<A extends ApplicationAuthServices>(input: AppDefinition<A>) {
	if (!['none', 'rls'].includes(input.tenancy)) {
		throw new TypeError('Application tenancy must be none or rls.');
	}

	if (typeof input.auth?.create !== 'function') {
		throw bootRefusal(
			'defineAuth: accounts need a users "model" (for example model: User) and a guard in "guards". Without accounts, give defineApp account services of your own.',
		);
	}

	if (
		input.activeTenantsOnly !== undefined &&
		(typeof input.activeTenantsOnly !== 'boolean' ||
			(input.activeTenantsOnly && input.resolveTenant))
	) {
		throw new TypeError(
			'activeTenantsOnly must be a boolean and requires the built-in tenant resolver.',
		);
	}

	const identity = input.queueIdentity;

	const httpExtensions = Object.freeze({ ...input.http });

	for (const hook of ['beforeAuthentication', 'renderError'] as const) {
		if (httpExtensions[hook] !== undefined && typeof httpExtensions[hook] !== 'function') {
			throw new TypeError(`The HTTP ${hook} extension must be a function.`);
		}
	}

	if (
		identity !== undefined &&
		(typeof identity?.handoff?.verify !== 'function' || typeof identity.handoff.seal !== 'function')
	) {
		throw new TypeError('Queue identity requires a signed handoff.');
	}

	if (identity?.systemJobs !== undefined && !Array.isArray(identity.systemJobs)) {
		throw new TypeError('Queue system job allowlist must be an array.');
	}

	for (const declaration of input.providers ?? []) {
		if (!isServiceDeclaration(declaration)) {
			throw new TypeError(
				'Application providers must be made by service, resourceService, valueService or aliasService.',
			);
		}

		if ('lifetime' in declaration && declaration.lifetime === 'execution') {
			throw new TypeError(
				`Application service "${serviceTokenName(declaration.token)}" must have application lifetime.`,
			);
		}
	}

	const schema = composeEnvSchemas(
		frameworkEnvSchema,
		structuredClone(input.environmentSchema ?? {}),
	);

	const definition = Object.freeze({
		...input,
		http: httpExtensions,
		queueIdentity:
			identity &&
			Object.freeze({
				handoff: identity.handoff,
				systemJobs: Object.freeze([...(identity.systemJobs ?? [])]),
			}),
		root: resolve(input.root),
		auth: Object.freeze({
			...input.auth,
			apiTokenScheme: apiTokenScheme(input.auth.apiTokenScheme),
		}),
		publicTenancy: snapshotPublicTenancy(input.publicTenancy),
		models: Object.freeze([...input.models]),
		discovery: Object.freeze({
			modules:
				input.discovery?.modules === undefined
					? undefined
					: Object.freeze([...input.discovery.modules]),
			packages: Object.freeze([...(input.discovery?.packages ?? [])]),
			excludeModules: Object.freeze([...(input.discovery?.excludeModules ?? [])]),
			jobs:
				input.discovery?.jobs === undefined ? undefined : Object.freeze([...input.discovery.jobs]),
			listeners:
				input.discovery?.listeners === undefined
					? undefined
					: Object.freeze([...input.discovery.listeners]),
		}),
		policies: definePolicies(input.policies ?? {}),
		outbox: Object.freeze({
			...input.outbox,
			listeners: Object.freeze([...input.outbox.listeners]),
		}),
		defaults: Object.freeze({ ...input.defaults }),
		providers: Object.freeze([...(input.providers ?? [])]),
	});

	const integrations = composeIntegrations(definition, definition.tenancy);

	// The application's own declarations win over the integrations' tables.
	const runtimeGrants = Object.freeze({
		...integrations.runtimeGrants,
		...definition.migrations?.runtimeGrants,
	});

	const modelDefinitions = definition.models;

	const activeTenantsOnly = definition.activeTenantsOnly === true;

	const tenantAccessSql = operationsTenantAccessSql(activeTenantsOnly);

	const customTenantResolver = definition.resolveTenant;

	const tenantResolver: NonNullable<AppDefinition<A>['resolveTenant']> =
		customTenantResolver ??
		((database, id) => resolveTenant(database, id, { activeOnly: activeTenantsOnly }));

	const moduleDiscovery = createModuleDiscovery({
		directory: resolve(definition.root, definition.modulesDirectory ?? 'src/modules'),
		manifest: definition.discovery.modules,
		packages: definition.discovery.packages,
		exclude: definition.discovery.excludeModules,
	});

	const loadAppModules = moduleDiscovery.load;

	const {
		commands: migrations,
		migrateFromBoot,
		loadMigrations,
	} = composeMigrationCommands({
		directory: resolve(definition.root, definition.migrations?.directory ?? 'src/db/migrations'),
		allowMissingDirectory: definition.migrations?.directory === undefined,
		tenancy: definition.tenancy,
		scim: definition.auth.scimSchema === true,
		defaults: definition.defaults,
		database: definition.database,
		ensureDatabase: definition.ensureDatabase,
		runtimeGrants,
		initializeLocalWorkspace: definition.migrations?.initializeLocalWorkspace,
		migrate: definition.migrate,
	});

	const buildRoutes = definition.routes ?? buildApplicationRoutes;

	/** Boots the application in `options.mode` (command when omitted) and returns that mode's result. */
	function bootstrapApp(options: BootOptionsFor<'http'>): Promise<HttpBootstrappedApp>;
	function bootstrapApp(options: BootOptionsFor<'worker'>): Promise<WorkerBootstrappedApp>;
	function bootstrapApp(
		options: BootOptionsFor<'outbox-worker'>,
	): Promise<OutboxWorkerBootstrappedApp>;
	function bootstrapApp(options?: CommandBootOptions): Promise<CommandBootstrappedApp>;
	function bootstrapApp<M extends BootMode>(
		options: BootOptionsFor<M>,
	): Promise<BootstrappedAppFor<M>>;
	function bootstrapApp(options?: BootstrapOptions): Promise<BootstrappedApp>;
	function bootstrapApp(options: BootstrapOptions = {}): Promise<BootstrappedApp> {
		return bootApplication(options);
	}

	async function bootApplication(
		options: BootstrapOptions,
		{
			inspection,
			environment = resolveBootEnvironment(definition, options.environment ?? process.env),
		}: {
			inspection?: { details?: ApplicationInspection };
			environment?: ReturnType<typeof resolveBootEnvironment>;
		} = {},
	): Promise<BootstrappedApp> {
		const profile = bootProfile(options.mode ?? 'command');

		const {
			dbOptions,
			privileged,
			production,
			env,
			frontendMode,
			serviceConfig,
			queueRuntime,
			retryPolicy,
			responsePolicy,
			intendedUrl,
			flash,
			config,
		} = resolveBootConfiguration(definition, environment, schema, options.mode === 'http');

		const unconfigured = unmetCapabilities(env, definition.auth.capabilities);

		// Serving HTTP needs every provider. Migrations, operator commands and workers do not.
		if (unconfigured && options.mode === 'http') {
			throw bootRefusal(unconfigured);
		}

		if (options.testing && (production || !selectedTestDatabase(env))) {
			throw new Error(
				'Testing tools require a dedicated database selected through testEnvironment.',
			);
		}

		// The framework's own lines go to the logging buffer, whatever this token holds.
		if (options.testing?.services?.some(({ token }) => token === CORE_LOGGER_TOKEN)) {
			throw new TypeError(
				'testing.services cannot replace the logger. Capture log output with the logging.sink boot option.',
			);
		}

		const testMail = options.testing?.mail;

		const drivers = resolveApplicationDrivers(
			env,
			testMail ? { ...definition, mail: () => testMail } : definition,
		);

		const logging = createApplicationLogging(env, options.logging);

		const logger = logging.logger;

		const authEvents = new AuthEvents(options.authEventLogger ?? logger);

		let invoke: PersistenceInvocation | undefined;

		// Account mail goes through whatever CORE_MAIL_TOKEN holds once services exist.
		let mail = drivers.mail;

		const run: PersistenceInvocation = (...args) => {
			if (!invoke) {
				throw new Error('Application persistence is not available during tenancy configuration.');
			}

			return invoke(...args);
		};

		// Platform services and explicit command boots receive the dedicated connection.
		let invokeOperations: PersistenceInvocation = run;

		const operations: PersistenceInvocation = (...args) =>
			runWithLogger(logger, () => invokeOperations(...args));

		const invokeRequestTenancy: PersistenceInvocation = (envelope, work, options) => {
			const requestSignal = currentRequestMeta().request?.signal;

			if (!requestSignal) {
				return operations(envelope, work, options);
			}

			const execution = normalizeExecutionEnvelope(envelope);

			const signal = execution.signal
				? AbortSignal.any([requestSignal, execution.signal])
				: requestSignal;

			return operations({ ...execution, signal }, work, options);
		};

		const configuredTenancy =
			snapshotPublicTenancy(
				definition.createPublicTenancy?.(
					Object.freeze({ environment: env, invoke: invokeRequestTenancy }),
				),
			) ?? definition.publicTenancy;

		const tenantHosts = resolveApplicationPublicTenancy(
			config.appUrl,
			production,
			configuredTenancy,
		);

		const isolated = privileged
			? { connection: 'operations', token: createServiceToken<DatabaseSession>('app.operations') }
			: undefined;

		const requestTenantResolver = isolated
			? createPrivilegedTenantResolver(
					invokeRequestTenancy,
					customTenantResolver ?? { activeOnly: activeTenantsOnly },
				)
			: undefined;

		const assembleMode = profile.prepare(env);

		let databasePools!: NonNullable<MetricsRuntimeOptions['databasePools']>;

		const passwordResets = createPasswordResetDispatcher(run, logger, {
			maxPending: passwordResetMaxPending(env),
		});

		const http = createHttpAssembly({
			env,
			config,
			production,
			root: definition.root,
			logger,
			responsePolicy,
			renderJsonError: httpExtensions.renderError,
			serverOptions: options.server,
			healthProbes: () => healthProbes,
			buildRoutes: (dependencies) => {
				const routes = integrations.routes(
					dependencies,
					buildRoutes(dependencies, modules, { frontend: frontendMode }),
				);

				// An application's own `roleAbilities` or ability checker may grant what no list shows.
				const ownResolution =
					definition.auth.roleAbilities ||
					dependencies.container.resolve(CORE_ABILITY_CHECKER_TOKEN) !== frameworkAbilityChecker;

				if (!ownResolution && auth.grantedAbilities) {
					assertGrantedAbilities(getRouteInventory(routes), auth.grantedAbilities, {
						tokens: Boolean(auth.config.tokenEnabled || auth.config.jwtEnabled),
					});
				}

				return routes;
			},
			createMetrics: definition.metrics
				? () => {
						const { failedJobs, outbox, ...runtime } = options.runtimeMetrics ?? {};

						const observe = () =>
							createOwnedReadOnlyObservation(
								handle.application,
								isolated?.connection ?? 'main',
								isolated ? { session: isolated.token } : undefined,
							);

						return createMetricsRuntime({
							...runtime,
							databasePools,
							passwordResets,
							...(failedJobs ? { failedJobs: { ...failedJobs, observeReadOnly: observe() } } : {}),
							...(outbox ? { outbox: { ...outbox, observeReadOnly: observe() } } : {}),
						});
					}
				: undefined,
		});

		// Modules load before auth: their abilities join the role abilities auth is created with,
		// and their models are composed before any connection, provisioning or migration.
		const modules = await loadAppModules();

		const models = composeModuleModels(modelDefinitions, modules);

		const auth = createBootAuth(definition, {
			modules,
			env,
			production,
			deferProviderSettings: options.mode !== 'http',
			authEvents,
			credentialAdmission: http.credentialAdmission,
			resolveTenant: requestTenantResolver,
			dispatchPasswordReset: passwordResets,
			runInTenant: createTenantRunner(run),
			mail: { send: (message) => mail.send(message) },
		});

		const redisUrl = env.REDIS_URL?.trim();

		let expectedMigrations = migrationInventoryCheck([]);

		// An unsupported Redis refuses the boot before any schema side effect.
		if (!inspection) {
			if (redisUrl) {
				await assertRedisServerVersion(redisUrl, { warn: (message) => logger.warn(message) });
			}

			// The migration path closes its admin connection before runtime starts.
			const inventory = await migrateFromBoot(
				env,
				dbOptions,
				production,
				options.migrate === true,
				options.mode === 'http',
			);

			// Other modes read the migration files only if asked whether the schema is ready.
			expectedMigrations =
				options.mode === 'http'
					? migrationInventoryCheck(inventory)
					: async (database) => migrationInventoryCheck(await loadMigrations())(database);

			if (privileged) {
				await assertOperationsDatabase(privileged, undefined, dbOptions, activeTenantsOnly);
			}
		}

		const inspectTenantSchema = createTenantSchemaCheck(env, runtimeGrants);

		const listenerDeclarations = await discoverListeners(
			{
				directory: join(definition.root, 'src/listeners'),
				manifest: definition.discovery.listeners,
			},
			modules.flatMap((module) => module.listeners ?? []),
		);

		const registeredModels = Object.freeze([...models, ...(options.persistence?.models ?? [])]);

		const catalog =
			definition.automaticModelCacheInvalidation === false
				? listenerDeclarations
				: [
						createModelCacheInvalidationEffects(
							modules,
							{ cache: CORE_CACHE_TOKEN, queue: CORE_QUEUE_TOKEN },
							models,
							'inline',
						),
						...listenerDeclarations,
					];

		let auditExport!: AuditExporter;

		let frameworkQueue!: ApplicationQueue;

		let readyQueueServices!: QueueServices;

		let readyRegistry!: JobRegistry;

		let healthProbes!: HealthProbeRuntime;

		const queueServices: Pick<
			QueueServices,
			'admit' | 'assertStorageReady' | 'recordFailure' | 'runAttempt'
		> = {
			admit: (...args) => readyQueueServices.admit(...args),
			assertStorageReady: () => readyQueueServices.assertStorageReady(),
			recordFailure: (...args) => readyQueueServices.recordFailure(...args),
			runAttempt: (...args) => readyQueueServices.runAttempt(...args),
		};

		// Listeners resolve from the application container, bound when providers register.
		const listenerServices = createDeferredServices(
			'Durable listener services are unavailable until the application registers its providers.',
		);

		const durableListeners = [
			...integrations.listeners,
			...definition.outbox.listeners,
			...modules.flatMap((module) => module.durableListeners ?? []),
		];

		const outbox = createSqlOutboxBindings({
			invoke: run,
			operations: isolated && { connection: isolated.connection, invoke: operations },
			connection: 'main',
			tenancy: definition.tenancy,
			listeners: durableListeners,
			maxAttempts: definition.outbox.maxAttempts,
			retryDelayMs: definition.outbox.retryDelayMs,
			services: listenerServices.services,
			resolveTenant: tenantResolver,
		});

		const operationsToken = profile.operator ? definition.outbox.operationsToken : undefined;

		let publisher!: BootstrappedApp['outbox'];

		let coordinator!: SqlOutbox;

		/** The route names are those of the container that the providers fill. */
		let routeOwner!: object;

		const url = routeUrls(() => routeOwner);

		// What APPLICATION_URL holds once services exist: `url`, unless a test replaces it.
		let resolvedUrl = url;

		const modeAssembly = assembleMode({
			logger,
			http,
			outboxToken: outbox.token,
			queueWorker: {
				queueServices,
				registry: () => readyRegistry,
				runtime: queueRuntime,
				retryPolicy,
				logger,
			},
		});

		const handle = createApplicationContext({
			logger,
			connection: 'main',
			http: {
				extensions: httpExtensions,
				metadata: auth.metadata,
				authEvents,
				invalidSessionCookie: {
					name: sessionBrowserCookieName(
						auth.config.sessionCookie.cookieName,
						auth.config.sessionCookie.production,
					),
					expiredHeader: clearSessionCookie(auth.config.sessionCookie),
				},
				responsePolicy,
				intendedUrl,
				flash,
				features: {
					emailVerificationRequired: auth.config.emailVerification !== false,
					viewsEnabled: isViewsMode(frontendMode),
					publicReadsEnabled: env.FEATURE_PUBLIC_READS === 'true',
					sessionEnabled: auth.config.sessionEnabled,
					tokenEnabled: auth.config.tokenEnabled,
					jwtEnabled: auth.config.jwtEnabled,
					basicEnabled: auth.config.basicEnabled,
					etagEnabled: env.FEATURE_ETAG !== 'false',
				},
				csrf:
					auth.config.sessionEnabled !== false || isViewsMode(frontendMode)
						? {
								token: csrfTokenOptionsFromEnvironment(env),
								allowDevelopmentHeaders: !production && env.AUTH_DEV_HEADERS === 'true',
							}
						: undefined,
				tenancy: definition.tenancy,
				production,
				allowTenantDevHeaders: !production && env.TENANT_DEV_HEADERS === 'true',
				signatureSecret: auth.config.signatureSecret,
				passwordConfirmation: auth.config.passwordConfirmation,
				publicTenancy: tenantHosts,
				scim: auth.config.scimTenantForToken
					? createScimAuthenticator({
							authEvents,
							resolveToken: auth.config.scimTenantForToken,
							resolveTenant: requestTenantResolver
								? (_database, id) => requestTenantResolver(id)
								: tenantResolver,
						})
					: undefined,
			},
			onConstructed: (owner) => {
				invoke = owner.invoke;

				if (isolated) {
					invokeOperations = createPersistenceInvocation(owner.application, isolated.token);
				}

				options.onConstructed?.(owner.application);

				return undefined;
			},
			providersFromScope: (scope) => {
				scope.resolve(CORE_LOGGER_TOKEN);
				healthProbes = scope.resolve(HEALTH_PROBES_TOKEN);

				if (definition.metrics) {
					databasePools =
						options.runtimeMetrics?.databasePools ?? scope.resolve(DATABASE_POOL_METRICS_TOKEN);
				}

				readyRegistry = scope.resolve(QUEUE_JOB_REGISTRY_TOKEN);
				auditExport = scope.resolve(APPLICATION_AUDIT_EXPORT);
				readyQueueServices = scope.resolve(APPLICATION_QUEUE_SERVICES);
				frameworkQueue = scope.resolve(APPLICATION_QUEUE);

				coordinator = scope.resolve(outbox.token);

				publisher = scope.resolve(APPLICATION_OUTBOX);
				resolvedUrl = scope.resolve(APPLICATION_URL);
				mail = scope.resolve(CORE_MAIL_TOKEN);

				return [
					{
						name: 'app.listener-services',
						register({ container }) {
							listenerServices.attach(container);
						},
					},
					...createApplicationProviders({
						definition,
						moduleJobs: [...integrations.jobs, ...modules.flatMap((module) => module.jobs ?? [])],
						env,
						auth,
						cache: scope.resolve(CORE_CACHE_TOKEN),
						queue: {
							...frameworkQueue.capabilities,
							dispatcher: scope.resolve(CORE_QUEUE_TOKEN),
						},
						queueServices: scope.resolve(APPLICATION_QUEUE_SERVICES),
						events: scope.resolve(CORE_EVENT_BUS_TOKEN),
						billing: scope.resolve(APPLICATION_BILLING),
						webhooks: scope.resolve(APPLICATION_WEBHOOKS),
						storage: scope.resolve(CORE_STORAGE_TOKEN),
						registry: readyRegistry,
						appConfig: config,
						publicTenancy: tenantHosts,
						serviceConfig,
						logger: scope.resolve(CORE_LOGGER_TOKEN),
					}),
					createApplicationDriverProvider({
						mail,
						storage: scope.resolve(CORE_STORAGE_TOKEN),
					}),
					{
						name: 'application.http-metrics',
						register({ container }) {
							container.set(CORE_HTTP_METRICS_TOKEN, scope.resolve(CORE_HTTP_METRICS_TOKEN));
						},
					},
					...modules.flatMap((module) => module.providers ?? []),
					{
						name: 'app.outbox',
						register({ container }) {
							routeOwner = container;
							container.set(APPLICATION_URL, resolvedUrl);
							container.set(APPLICATION_OUTBOX, publisher);

							if (operationsToken) {
								container.set(
									operationsToken,
									Object.freeze({
										getDelivery: coordinator.getDelivery.bind(coordinator),
										replay: coordinator.replay.bind(coordinator),
									}),
								);
							}
						},
					},
					{
						name: 'app.policies',
						boot({ container }) {
							const registry = container.resolve(CORE_POLICY_REGISTRY_TOKEN);

							const registered = new Set<string>();

							for (const policies of [
								definition.policies,
								...modules.map((module) => module.policies ?? {}),
							]) {
								for (const [name, policy] of Object.entries(policies)) {
									if (registered.has(name)) {
										throw new Error(`Policy resource "${name}" is already registered.`);
									}

									registered.add(name);
									registry.register(name, policy);
								}
							}

							if (inspection) {
								inspection.details = applicationInspection(
									models,
									registered,
									listenerDeclarations,
									durableListeners,
									{
										production,
										frontend: frontendMode,
										tenancy: definition.tenancy,
										cache: serviceConfig.cacheOptions.driver,
										queue: retryPolicy.driver,
										mail: definition.mail ? 'custom' : env.MAIL_DRIVER === 'smtp' ? 'smtp' : 'log',
										storage: definition.storage ? 'custom' : serviceConfig.storageConfig.driver,
										logLevel: config.logLevel,
										port: config.port,
									},
								);
							}
						},
					},
					{
						name: 'app.services',
						register({ container }) {
							for (const token of [
								APPLICATION_ENVIRONMENT,
								APPLICATION_INVOKE,
								...definition.providers.map((declaration) => declaration.token),
							]) {
								const selected = eraseServiceToken(token);

								if (container.has(selected)) {
									throw new Error(
										`Application service "${serviceTokenName(selected)}" is already provided by the framework or another provider.`,
									);
								}

								container.set(selected, scope.resolve(selected));
							}
						},
					},
					...(definition.createContextProviders?.(env) ?? []),
					http.assembly,
				];
			},
			definition: {
				config: { application: { url: config.appUrl, production } },
				shutdownTimeoutMs: config.shutdownTimeoutMs,
				postCommitTimeoutMs: config.postCommitTimeoutMs,
				...(options.testing?.services ? { overrides: options.testing.services } : {}),
				providers: [
					...(options.providers ?? []),
					defineProvider({
						name: 'application.services',
						services: [
							...definition.providers,
							...(options.services ?? []),
							...outbox.services,
							// One public token per framework service, so application services can depend
							// on them. The queue, event bus and logger declare theirs below.
							service(APPLICATION_ENVIRONMENT, { create: () => env }),
							service(APPLICATION_URL, { create: () => url }),
							service(APPLICATION_INVOKE, {
								create: (): PersistenceInvocation => (envelope, work, invocation) =>
									handle.invoke(envelope, work, invocation),
							}),
							service(APPLICATION_OUTBOX, {
								dependencies: [outbox.token],
								create: (outbox) => outbox.asPublisher(),
							}),
							service(CORE_MAIL_TOKEN, { create: () => drivers.mail }),
							...createApplicationServices(env, run, definition.root, {
								queueIdentity: definition.queueIdentity,
								operations: isolated && operations,
								resolveTenant: tenantResolver,
								config: serviceConfig,
								logging,
								storage: drivers.storage,
								billing: integrations.billing,
								webhooks: integrations.webhooks,
							}),
							...createHealthProbeBindings({
								invoke: run,
								redisUrl: env.REDIS_URL,
								available: (): boolean => handle.application.state.phase === 'ready',
								schemaCheck: async (signal) => {
									if (isolated) {
										await operations(
											{
												kind: 'command',
												actor: { kind: 'system', policy: 'http.operations-health' },
												signal,
											},
											async ({ database }) => {
												await database.execute({ text: tenantAccessSql, params: [] });
											},
										);
									}

									return run(
										{
											kind: 'command',
											actor: { kind: 'system', policy: 'http.schema-health' },
											signal,
										},
										async ({ database }) => {
											if (!(await expectedMigrations(database))) {
												return 'The recorded migrations differ from the deployed migration files.';
											}

											const problems = (await inspectTenantSchema?.(database)) ?? [];

											if (problems.length) {
												return `Tenant isolation is incomplete: ${problems.map(({ name, reason }) => `${name} ${reason}`).join('; ')}.`;
											}

											if (definition.health && !(await definition.health(database))) {
												return 'The health check of defineApp returned false.';
											}

											return true;
										},
									);
								},
							}),
							...(inspection
								? []
								: createDatabaseReadinessBindings(
										'main',
										{
											...env,
											APP_DATABASE_URL: dbOptions.url,
										},
										inspectTenantSchema,
									)),
							...catalog.flatMap((declaration) => declaration.services),
							...createDatabaseBindings({
								default: 'main',
								connections: privileged
									? { main: dbOptions, operations: privileged }
									: { main: dbOptions },
								isolated,
								preparation: [outbox.token],
								models: registeredModels,
								modelEffects: [
									...catalog.flatMap((declaration) => declaration.modelEffects),
									...(options.persistence?.modelEffects ?? []),
								],
							}),
						],
					}),
				],
				transports: [...(options.transports ?? []), ...modeAssembly.transports],
			},
		});

		const context = await handle.start();

		// Provider setup publishes the outbox and the boot phase assembles routes.
		try {
			const queue = context.container.resolve(CORE_QUEUE_TOKEN);

			// The framework binds its replayer; a provider that replaces the queue may rebind it.
			const queueCapabilities = effectiveQueueCapabilities(
				frameworkQueue,
				queue,
				context.container.resolve(CORE_FAILED_JOB_REPLAYER_TOKEN),
			);

			const services = createModuleServices(context.dependencies);

			const fields = modeAssembly.fields({
				outbox: coordinator,
				operations: isolated ? operations : undefined,
			});

			return {
				application: handle.application,
				...(options.testing
					? {
							testFixtures: createTestFixtures({
								environment: env,
								invoke: run,
								operations: isolated ? operations : undefined,
								resolveTenant: tenantResolver,
								accounts: definition.auth.accounts,
								outbox: coordinator,
							}),
						}
					: {}),
				auditExport,
				invoke: context.invoke,
				outbox: publisher,
				context,
				routes: http.routes,
				url: resolvedUrl,
				config,
				queue,
				queueCapabilities,
				queueServices: readyQueueServices,
				registry: readyRegistry,
				...(fields.mode === 'command'
					? {
							...fields,
							models: registeredModels,
							unmetCapabilities: unconfigured,
							services,
							moduleSchedules: Object.freeze(
								modules.flatMap((module) =>
									module.schedule
										? [(schedule: ApplicationSchedule) => module.schedule?.(schedule, services)]
										: [],
								),
							),
						}
					: fields),
			};
		} catch (error) {
			await handle.application.stop({ reason: 'STARTUP_FAILED' });
			throw error;
		}
	}

	/** `bootstrapApp` without schema changes unless the options ask for them. */
	function createApp(options: BootOptionsFor<'http'>): Promise<HttpBootstrappedApp>;
	function createApp(options: BootOptionsFor<'worker'>): Promise<WorkerBootstrappedApp>;
	function createApp(
		options: BootOptionsFor<'outbox-worker'>,
	): Promise<OutboxWorkerBootstrappedApp>;
	function createApp(options?: CommandBootOptions): Promise<CommandBootstrappedApp>;
	function createApp<M extends BootMode>(
		options: BootOptionsFor<M>,
	): Promise<BootstrappedAppFor<M>>;
	function createApp(options?: BootstrapOptions): Promise<BootstrappedApp>;
	function createApp(options: BootstrapOptions = {}): Promise<BootstrappedApp> {
		return bootstrapApp({ migrate: false, ...options });
	}

	/** Compile the application route inventory without acquiring a transport or probing live data. */
	async function inspectRoutes(environment: NonNullable<BootstrapOptions['environment']>) {
		const snapshot = Object.freeze({ ...environment });

		const inspection: { details?: ApplicationInspection } = {};

		const app = await bootApplication({ mode: 'command', environment: snapshot }, { inspection });

		try {
			return { inventory: getRouteInventory(app.routes), details: inspection.details };
		} finally {
			await app.context.dispose();
		}
	}

	/** HTTP acquisition is declared before startup, never added to an already ready application. */
	function createAppServer(
		options: Omit<BootstrapOptions, 'mode'> = {},
	): Promise<HttpBootstrappedApp> {
		return bootstrapApp({ ...options, mode: 'http' });
	}

	/**
	 * Resolve `environment` the way a boot does, with this application's defaults, and apply the
	 * same validation and production rules, without connecting or starting anything. Throws what
	 * the boot would throw; prints the boot's production warnings.
	 */
	function checkEnvironment(environment: Readonly<Record<string, string | undefined>>): void {
		const resolved = resolveBootEnvironment(definition, environment);

		resolveBootConfiguration(definition, resolved, schema, true);

		const unconfigured = unmetCapabilities(resolved.env, definition.auth.capabilities);

		if (unconfigured) {
			throw bootRefusal(unconfigured);
		}
	}

	/**
	 * Give `work` the models this application registers and a connection of the runtime role,
	 * without booting: no provider registers or boots, and no queue, cache, Redis or server starts.
	 * Module files are imported for the models they declare. The connection closes on every path.
	 */
	async function readModels<T>(
		environment: Readonly<Record<string, string | undefined>>,
		work: (registered: RegisteredModels) => Promise<T>,
	): Promise<T> {
		const { dbOptions } = resolveBootConfiguration(
			definition,
			resolveBootEnvironment(definition, environment),
			schema,
			false,
		);

		const models = Object.freeze([
			...composeModuleModels(modelDefinitions, await loadAppModules()),
		]);

		const { createBunSqlPool } = await import('@getstrata/core/database/bunSql');

		const connection = createBunSqlPool({ ...dbOptions, max: 1 });

		try {
			return await work({
				models,
				execute: async <Row>({ text, params }: { text: string; params: unknown[] }) =>
					await connection.unsafe<Row[]>(text, params),
			});
		} finally {
			await connection.close();
		}
	}

	const accounts = definition.auth.accounts;

	/** The account commands run against a command boot of this application. */
	function accountCommandOptions(
		accountDirectory: AccountDirectoryDefinition,
		environment: Readonly<Record<string, string | undefined>>,
	) {
		const snapshot = resolveBootEnvironment(definition, environment);

		return {
			accounts: accountDirectory,
			environment: snapshot.env,
			boot: () => bootApplication({ migrate: false, mode: 'command' }, { environment: snapshot }),
		};
	}

	const accountCommands: AccountCommands | undefined =
		accounts &&
		Object.freeze({
			tenantRequired: accounts.rls,
			...(accounts.rls
				? {
						createWorkspace: (
							slug: string,
							environment: Readonly<Record<string, string | undefined>>,
						) => createWorkspace(accountCommandOptions(accounts, environment), slug),
					}
				: {}),
			...(definition.auth.initialAdmin === true
				? {
						provisionInitialAdmin: (
							input: InitialAdminInput,
							environment: Readonly<Record<string, string | undefined>>,
						) => provisionInitialAdmin(accountCommandOptions(accounts, environment), input),
					}
				: {}),
			...(accounts.schema.mfa
				? {
						resetMfa: (email: string, environment: Readonly<Record<string, string | undefined>>) =>
							resetAccountMfa(accountCommandOptions(accounts, environment), email),
					}
				: {}),
			rotateEncryption: (environment: Readonly<Record<string, string | undefined>>) =>
				rotateAccountEncryption(accountCommandOptions(accounts, environment)),
		});

	return Object.freeze({
		bootstrapApp,
		loadAppModules,
		checkEnvironment,
		createApp,
		createAppServer,
		inspectRoutes,
		migrations: Object.freeze({ ...migrations, readModels }),
		accountCommands,
		/** The account directory, for seeds and scripts that write accounts. */
		accounts: definition.auth.accounts,
	});
}

/** What `migrations.readModels` of `defineApp` hands its callback. */
export interface RegisteredModels {
	readonly models: NonNullable<DatabaseDefinition['models']>;
	execute<Row>(query: { text: string; params: unknown[] }): Promise<readonly Row[]>;
}

/** What `strata auth:provision-admin` and `strata encryption:rotate` run. */
export interface AccountCommands {
	/** Tenancy applications provision the first admin into an existing tenant. */
	readonly tenantRequired: boolean;
	readonly createWorkspace?: (
		slug: string,
		environment: Readonly<Record<string, string | undefined>>,
	) => Promise<TenantContext>;
	/** Present only when the definition sets `auth.initialAdmin`. */
	readonly provisionInitialAdmin?: (
		input: InitialAdminInput,
		environment: Readonly<Record<string, string | undefined>>,
	) => Promise<{ readonly otpauth: string } | undefined>;
	/** Operator-only recovery after verifying a user's identity out of band. */
	readonly resetMfa?: (
		email: string,
		environment: Readonly<Record<string, string | undefined>>,
	) => Promise<void>;
	/** Returns how many accounts were rewritten, or undefined when nothing is encrypted. */
	rotateEncryption(
		environment: Readonly<Record<string, string | undefined>>,
	): Promise<number | undefined>;
}

export type { MigrationCommands };
export { initialAdminRefusalMessage } from './accountCommands';

/**
 * The capabilities of the queue bound to CORE_QUEUE_TOKEN. Job control stays on the framework
 * queue, whose keys `queue:work` consumes. Failed jobs replay through the bound queue only: a
 * replacement that left the framework's replayer in place gets none rather than a replay that
 * bypasses it.
 */
function effectiveQueueCapabilities(
	framework: ApplicationQueue,
	dispatcher: QueueDispatcher,
	replayer: FailedJobReplayer,
): QueueCapabilities {
	const own = framework.capabilities;

	const replaced = dispatcher !== own.dispatcher && dispatcher !== framework;

	return Object.freeze({
		dispatcher,
		controller: own.controller,
		failedJobs: replaced && replayer === own.failedJobs ? undefined : replayer,
	});
}

export { serveApplication, type ServeApplicationOptions } from './application/serve';
export { APPLICATION_BILLING, APPLICATION_WEBHOOKS } from './application/services';
export {
	APPLICATION_ENVIRONMENT,
	APPLICATION_INVOKE,
	APPLICATION_OUTBOX,
	APPLICATION_URL,
} from './moduleServices';
export type { BillingOptions, StripeWebhookEvent } from './integrations/billing';
export { DispatchOutboundWebhookJob, type OutboundWebhooks } from './webhooks';

/** Register application routes alongside discovered modules, using the same middleware. */
export function applicationRoutes({
	api,
	web,
}: {
	/** What `src/routes/api.ts` exports. */
	readonly api: NonNullable<AppModule['routes']>;
	/** What `src/routes/web.ts` exports. */
	readonly web: NonNullable<AppModule['webRoutes']>;
}): typeof buildApplicationRoutes {
	return (dependencies, modules, options) =>
		buildApplicationRoutes(
			dependencies,
			[...modules, { name: 'application', routes: api, webRoutes: web }],
			options,
		);
}

/** Check the required migration in the application's ordinary database scope. */
export function readyAfterMigration(name: string) {
	return async (
		database: Pick<import('@getstrata/core/database/session').DatabaseSession, 'execute'>,
	) => {
		const applied = await database.execute({
			text: 'SELECT name FROM framework_migrations WHERE name = $1',
			params: [name],
		});

		return applied.length === 1;
	};
}

export function buildApplicationRoutes(
	dependencies: import('./contracts').AppDependencies,
	modules: readonly AppModule[],
	options: { frontend: FrontendMode },
): AppRouteMap {
	const views = isViewsMode(options.frontend);

	return buildModuleRoutes(dependencies, { modules, surfaces: views ? ['web', 'api'] : ['api'] });
}
