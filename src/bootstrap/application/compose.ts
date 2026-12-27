import { resolve } from 'node:path';

import type { Server } from 'bun';

import type { AuditExporter } from '#core/audit/exportAuditLogs';
import { apiTokenScheme } from '#core/auth/guard';
import { policyResourceName } from '#core/auth/policy';
import { createScimAuthenticator } from '#core/auth/scimAuthMiddleware';
import { clearSessionCookie, sessionBrowserCookieName } from '#core/auth/sessionCookie';
import { composeEnvSchemas, type EnvSchema } from '#core/config/envSchema';
import type { Application, ProviderDefinition } from '#core/contracts/application';
import type { AppRouteDeclarations } from '#core/contracts/di';
import type { PersistenceInvocation, SelectedSession } from '#core/contracts/persistence';
import {
	CACHE_TOKEN,
	CORE_FAILED_JOB_REPLAYER_TOKEN,
	CORE_HTTP_METRICS_TOKEN,
	CORE_HTTP_THROTTLE_STORE_TOKEN,
	CORE_HTTP_THROTTLES_TOKEN,
	CORE_POLICY_REGISTRY_TOKEN,
	EVENTS_TOKEN,
	LOGGER_TOKEN,
	MAIL_TOKEN,
	NOTIFICATIONS_TOKEN,
	QUEUE_TOKEN,
	STORAGE_TOKEN,
} from '#core/contracts/serviceTokens';
import { service, type ServiceDeclaration } from '#core/contracts/services';
import {
	createDeferredServices,
	createServiceToken,
	eraseServiceToken,
	type ServiceToken,
	serviceTokenName,
} from '#core/contracts/token';
import { resolveFieldEncryptionKeyring } from '#core/crypto/fieldEncryption';
import { createDatabaseBindings } from '#core/database/bindings';
import type { DatabaseDefinition } from '#core/database/bindings';
import { isModelClass, modelTable } from '#core/database/model';
import { modelEncryptedColumns } from '#core/database/modelAuthoring';
import { createOwnedReadOnlyObservation } from '#core/database/ownedReadOnlyObservation';
import type { DatabaseConnectionOptions, DatabaseSession } from '#core/database/session';
import {
	DATABASE_MANAGER_TOKEN,
	DATABASE_POOL_METRICS_TOKEN,
	ISOLATED_DATABASE_MANAGER_TOKEN,
} from '#core/database/tokens';
import type { DurableListener } from '#core/events/outbox/index';
import {
	createSqlOutboxBindings,
	type OutboxWorkerTransport,
	type SqlOutbox,
} from '#core/events/outbox/index';
import { csrfTokenOptionsFromEnvironment } from '#core/http/csrfToken';
import { currentRequestMeta } from '#core/http/requestMetaContext';
import type { ApplicationThrottles, ThrottleStore } from '#core/http/throttleMiddleware';
import { runWithLogger } from '#core/logging/logger';
import type { LogWriter } from '#core/logging/logger';
import type { MailDriver, MailSender } from '#core/mail/mailer';
import { NotificationDispatcher } from '#core/notifications/dispatcher';
import type { Notification } from '#core/notifications/notification';
import type {
	DatabaseNotificationStore,
	Notifiable,
	NotificationChannels,
	Notifications,
} from '#core/notifications/types';
import type { QueueServices } from '#core/queue/createAppQueue';
import type {
	ApplicationQueue,
	FailedJobReplayer,
	QueueCapabilities,
	QueueDispatcher,
} from '#core/queue/index';
import { JOB_THROTTLE_TOKEN } from '#core/queue/job';
import { type JobRegistry, QUEUE_JOB_REGISTRY_TOKEN } from '#core/queue/jobRegistry';
import type { QueueWorkerTransport } from '#core/queue/queueWorkerTransport';
import { defineProvider, normalizeExecutionEnvelope } from '#core/runtime/application';
import { type FrontendMode, isViewsMode } from '#core/runtime/frontendMode';
import { type AuthEventLogger, AuthEvents } from '#core/security/securityEvents';
import type { StorageDriver } from '#core/storage/storage';
import type { PostgresRuntimeGrants } from '#core/tenant/enableTenantRls';
import type { PublicTenancyOptions } from '#core/tenant/publicTenantHost';
import { resolveTenant } from '#core/tenant/resolveTenant';
import type { TenantContext } from '#core/tenant/tenantContext';

import { createWorkspace, provisionInitialAdmin, resetAccountMfa } from '../accountCommands';
import type { InitialAdminInput } from '../accountCommands';
import {
	BILLING_TOKEN,
	ENVIRONMENT_TOKEN,
	LINKS_TOKEN,
	OUTBOX_TOKEN,
	URL_TOKEN,
	WORKSPACES_TOKEN,
} from '../applicationTokens';
import type { AccountDirectoryDefinition } from '../auth/accountDirectory';
import {
	type AccountMailDispatcher,
	accountMailMaxPending,
	createAccountMailDispatcher,
	createTenantRunner,
	type TenantRunner,
} from '../auth/accountWorkflows';
import type {
	AccountCapabilityFlags,
	AccountConfig,
	AccountServices,
	SwitchedConfig,
} from '../auth/accounts';
import {
	type AuthDefinition,
	composeDefinedAccounts,
	isAuthDefinition,
} from '../auth/definedAccounts';
import type { MetadataAuthOptions } from '../auth/metadataAuthManager';
import { bootRefusal, redacted } from '../bootRefusal';
import { buildModuleRoutes } from '../buildModuleRoutes';
import { type CommandScope, createCommandScope } from '../commandScope';
import type {
	AppDependencies,
	AppModule,
	AppRouteMap,
	ModuleServices,
	SeedContext,
} from '../contracts';
import {
	createDatabaseReadinessBindings,
	createTenantSchemaCheck,
	migrationInventoryCheck,
} from '../databaseReadiness';
import type { JobManifestEntry } from '../discovery';
import {
	discover,
	type DiscoverOptions,
	type Found,
	misplacedDirectories,
	partitionListeners,
	type RegisteredDeclarations,
	snapshotRegistered,
} from '../discovery';
import { rotateEncryption } from '../encryptionRotation';
import { frameworkEnvSchema } from '../env';
import { LISTENER_SERVICES_TOKEN } from '../eventBusToken';
import { createHealthProbeBindings, HEALTH_PROBES_TOKEN, type HealthProbeRuntime } from '../health';
import { throttleStoreFactory } from '../httpKernel';
import type { IntegrationSelection } from '../integrations/compose';
import { composeIntegrations } from '../integrations/compose';
import { installLanguages, type LanguageSetting } from '../language';
import type { ListenerDeclarations } from '../listeners';
import { createModelCacheInvalidationEffects } from '../listeners/invalidateCacheOnModelWrite';
import type { ModuleAdminGrants, ModuleWorkspaceGrants } from '../membershipService';
import { createMetricsRuntime, type MetricsRuntimeOptions } from '../metricsRoutes';
import { composeMigrationCommands, type MigrationCommands } from '../migrationCommands';
import {
	assertGrantedAbilities,
	assertNoSignInRoutes,
	composeModuleModels,
} from '../moduleComposition';
import { APPLICATION_INVOKE, createModuleServices, servicesOver } from '../moduleServices';
import { assertOperationsDatabase, OPERATIONS_TENANT_ACCESS_SQL } from '../operationsDatabase';
import type {
	ApplicationHttpExtensions,
	HttpPersistenceOptions,
	MetadataPorts,
} from '../persistenceContracts';
import { createPersistenceInvocation } from '../persistenceInvocation';
import { SYSTEM_JOB_NAMES } from '../queue/defaultJobs';
import { assertRedisServerVersion } from '../redisServerVersion';
import { getRouteInventory } from '../routePlan';
import { resourceTokenAbilities } from '../router/define';
import { linkMethod, routeUrls } from '../router/registry';
import type { UrlFor } from '../router/types';
import { type ApplicationSchedule, createAppSchedule } from '../schedule';
import { createSeedRunner } from '../seeding';
import type { LinkSettings } from '../signedLinks';
import { createPrivilegedTenantResolver } from '../tenantResolution';
import { selectedTestDatabase } from '../testDatabase';
import type { TestTools } from '../testing/tools';
import type { NativeServerOptions } from '../web/server';
import { createWorkspaceOrigin, type WorkspaceOrigin } from '../workspaceOrigin';
import { createWorkspaceService } from '../workspaceService';

import type { AssemblyStep } from './assembly';
import { createBootAuth } from './authentication';
import {
	type loadApplicationConfig,
	resolveApplicationPublicTenancy,
	snapshotPublicTenancy,
} from './config';
import {
	resolveBootConfiguration,
	resolveBootEnvironment,
	unmetCapabilities,
} from './configuration';
import { createApplicationContext, type InitializedAppContext } from './context';
import { environmentDatabase, environmentProvisioning } from './database';
import {
	type ApplicationDriverFactories,
	createApplicationDriverProvider,
	resolveApplicationDrivers,
} from './drivers';
import { createHttpAssembly } from './http';
import { type ApplicationLoggingOptions, createApplicationLogging } from './logging';
import { bootProfile } from './profiles';
import {
	APPLICATION_AUDIT_EXPORT,
	APPLICATION_QUEUE,
	APPLICATION_QUEUE_SERVICES,
	APPLICATION_WEBHOOKS,
	createApplicationProviders,
	createApplicationServices,
} from './services';
import { createStoredEmailReadiness } from './storedEmailForm';

export interface BootstrapOptions {
	/** Enable test tools, and replace drivers, in an explicitly selected test database. */
	testing?: {
		readonly mail?: MailDriver;
		/** Told each notification after it was delivered. */
		readonly notified?: (recipient: Notifiable, notification: Notification) => void;
		/** Receives the log instead of the process streams. */
		readonly log?: import('#core/logging/logger').LogSink;
		readonly storage?: StorageDriver;
		/** Replace a registered service by its token. */
		readonly services?: readonly ServiceDeclaration[];
	};
	/** Per-boot bounded logging; external sink closure requires closeSink: true. */
	logging?: ApplicationLoggingOptions;
	/** Complete environment input for this boot. Defaults to process.env. */
	environment?: Readonly<Record<string, string | undefined>>;
	/** Schema changes are explicit in every environment. Defaults to false. */
	migrate?: boolean;
	transports?: readonly import('#core/contracts/application').TransportDefinition[];
	providers?: readonly ProviderDefinition[];
	services?: readonly ServiceDeclaration[];
	persistence?: Pick<
		import('#core/database/bindings').DatabaseDefinition,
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
	readonly testTools?: TestTools;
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
	 * QUEUE_TOKEN has it only if it also binds CORE_FAILED_JOB_REPLAYER_TOKEN.
	 */
	readonly queueCapabilities: QueueCapabilities;
	queueServices: import('#core/queue/createAppQueue').QueueServices;
	registry: JobRegistry;
}

/** The fields only one mode carries; on every other mode they are absent. */
type ModeOnlyField = 'server' | 'worker' | 'outboxWorker' | 'outboxOperations' | 'operations';

type AbsentExcept<K extends ModeOnlyField> = {
	readonly [P in Exclude<ModeOnlyField, K>]?: undefined;
};

/** `mode: 'http'`: the server is listening once the boot resolves. */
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
	/** A schedule holding the framework's tasks, the modules' and those of src/schedule.ts. */
	schedule(): Promise<ApplicationSchedule>;
	/** What commands and schedules are given. */
	readonly services: ModuleServices;
	/** Run a development seed in one transaction; under RLS, in the given workspace. */
	seed(
		run: (context: SeedContext) => unknown,
		options?: { readonly workspaceId?: number },
	): Promise<void>;
	/** The database access a command or the tinker prompt is given. */
	readonly commandScope: CommandScope;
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

/** The result of a boot in `mode`; a union when the mode is known only as a union. */
export type BootstrappedAppFor<M extends BootMode> = Extract<BootstrappedApp, { readonly mode: M }>;

/** Application-owned choices. Pools, transports and lifecycle assembly stay in the package. */
export interface ApplicationAuthServices {
	readonly metadata: HttpPersistenceOptions['metadata'];
	/** Every ability a role can hold, where the account services can list them. */
	readonly grantedAbilities?: readonly string[];
	readonly config: {
		readonly enterpriseLinkTarget?: import('../auth/accountCreation').IdentityLinking['target'];
		readonly signatureSecret: string;
		readonly sessionEnabled?: boolean;
		readonly tokenEnabled?: boolean;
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
	readonly dispatchAccountMail: AccountMailDispatcher;
	/** Runs account work in a workspace once the request's transaction has ended. */
	readonly runInTenant: TenantRunner;
	/** The application's mail sender, also bound to `MAIL_TOKEN`. */
	readonly mail: MailSender;
	/** Where the account mails of a workspace lead. */
	readonly workspaceOrigin?: WorkspaceOrigin;
	/**
	 * The workspace grants the application's modules declare. `createAccountServices` adds them
	 * to the configuration's workspace grants; a custom factory must do the same or refuse them.
	 */
	readonly moduleWorkspaceGrants?: ModuleWorkspaceGrants;
	readonly managerAbilities?: readonly string[];
	/**
	 * The modules' platform `admin` grants, by module. `createAccountServices` refuses them when
	 * the application uses workspace roles, where no request carries the platform role's grants.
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
	Pick<SqlOutbox, 'getDelivery' | 'listFailed' | 'replay' | 'pruneCompleted'>
>;

/** What `defineApplication` and the composition behind it take alike. */
export interface ApplicationSettings extends ApplicationDriverFactories, IntegrationSelection {
	/** The default of APP_NAME and APP_KEY_PREFIX. */
	readonly name?: string;
	readonly health?: (
		database: import('#core/database/session').DatabaseSession,
	) => Promise<boolean>;
	readonly http?: ApplicationHttpExtensions;
	/** Additional application settings validated by preflight and by boot. */
	readonly environmentSchema?: EnvSchema;
	/**
	 * What `services.notifications` delivers with besides mail: the store of the `database`
	 * channel and the application's own channels by name.
	 */
	readonly notifications?: Readonly<{
		database?: DatabaseNotificationStore;
		channels?: NotificationChannels;
	}>;
	/**
	 * Declarations listed here instead of discovered under the application root, for bundled
	 * applications and tests. A listed kind is not discovered, even when the list is empty.
	 */
	readonly register?: RegisteredDeclarations;
	/** The language of every request, or what chooses it; see the files of `src/lang`. */
	readonly language?: LanguageSetting;
}

export interface AppDefinition<A extends ApplicationAuthServices> extends ApplicationSettings {
	readonly root: string;
	/** The validated `throttles` setting of the application. */
	readonly throttles?: ApplicationThrottles;
	/**
	 * The runtime connection. Omitted, DATABASE_URL (or APP_DATABASE_URL) names it and the
	 * framework provisions its local roles.
	 */
	readonly database?: (
		env: Readonly<Record<string, string | undefined>>,
	) => DatabaseConnectionOptions;
	readonly auth: {
		/** The token alone determines the services type; `create` must return a value of that type. */
		readonly create: (options: ApplicationAuthOptions) => NoInfer<A>;
		readonly token: ServiceToken<A>;
		/** Explicitly omit cookie support for an API without browser sessions. */
		readonly session?: boolean;
		/** HTTP Authorization scheme for opaque API tokens; defaults to Bearer. */
		readonly apiTokenScheme?: string;
		/**
		 * The account directory of the users table. With it, `defineApplication` returns the
		 * `accountCommands` behind `strata auth:provision-admin`.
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
		dependencies: import('../contracts').AppDependencies,
		modules: readonly AppModule[],
		options: { frontend: FrontendMode },
	) => AppRouteDeclarations;
	readonly outbox?: {
		readonly maxAttempts?: number;
		readonly retryDelayMs?: number;
	};
	readonly tenancy: 'none' | 'rls';
	readonly publicTenancy?: PublicTenancyOptions;
	/** Serve each workspace on the subdomain of APP_URL that its slug names. */
	readonly tenantSubdomains?: boolean;
	/** Supply per-boot public tenancy, falling back to the static options when omitted. */
	readonly createPublicTenancy?: PublicTenancyFactory;
	/** Resolve application tenant metadata for SCIM and durable delivery. */
	readonly resolveTenant?: (database: SelectedSession, id: number) => Promise<TenantContext | null>;
	readonly frontend: FrontendMode;
	readonly metrics?: boolean;
	/** Assemble app context providers per boot, before route factories and transports. */
	readonly createContextProviders?: (
		environment: Readonly<Record<string, string | undefined>>,
	) => readonly AssemblyStep[];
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

type DefinedAccountsAppDefinition = Omit<AppDefinition<AccountServices<AccountConfig>>, 'auth'> & {
	readonly auth: AuthDefinition;
};

/** What `defineApplication` derives before the application is composed. */
type ComposedDefinition<A extends ApplicationAuthServices> = AppDefinition<A> & {
	/** Set for accounts built from `defineAuth`: their models join the application's. */
	readonly accountModels?: (
		declared: NonNullable<DatabaseDefinition['models']>,
	) => NonNullable<DatabaseDefinition['models']>;
	/** The token abilities of the application's own `resource()` routes. */
	readonly resourceAbilities?: readonly string[];
	/** `false` for an application without `auth`, whose routes may then ask for no sign-in. */
	readonly signIn?: false;
};

function hasDefinedAccounts(
	input: DefinedAccountsAppDefinition | AppDefinition<ApplicationAuthServices>,
): input is DefinedAccountsAppDefinition {
	return isAuthDefinition(input.auth);
}

export function composeDefinition<D extends object>(
	input: DefinedAccountsAppDefinition & { readonly auth: D },
	composedAccounts?: ReturnType<typeof composeDefinedAccounts>,
): ReturnType<typeof composeApplication<AccountServices<AccountConfig>>> & {
	/** The account directory `defineApplication` built from the auth configuration. */
	readonly accounts: AccountDirectoryDefinition;
	/** Resolves the account services, typed by what the auth configuration selects. */
	readonly accountServices: ServiceToken<DefinedAccountServices<D>>;
};

export function composeDefinition<A extends ApplicationAuthServices>(
	input: ComposedDefinition<A>,
): ReturnType<typeof composeApplication<A>>;

export function composeDefinition(
	input: DefinedAccountsAppDefinition | ComposedDefinition<ApplicationAuthServices>,
	/** Accounts composed before, so that one definition keeps one account token. */
	composedAccounts?: ReturnType<typeof composeDefinedAccounts>,
) {
	const resourceAbilities = input.routes ? routeFactoryAbilities.get(input.routes) : undefined;

	if (!hasDefinedAccounts(input)) {
		return composeApplication({ ...input, resourceAbilities });
	}

	const accounts = composedAccounts ?? composeDefinedAccounts(input.auth, input);

	const composed = composeApplication({
		...input,
		resourceAbilities,
		auth: accounts.auth,
		accountModels: accounts.models,
		routes: accounts.routes(input.routes ?? buildApplicationRoutes, input.root),
	});

	return Object.freeze({
		...composed,
		accounts: accounts.auth.accounts,
		accountServices: accounts.auth.token,
	});
}

/** The declarations without the places they came from. */
function values<T>(found: readonly Found<T>[]): T[] {
	return found.map(({ value }) => value);
}

/**
 * The account columns' cipher, bound once at first use: its readers, and what `findByEmail` and
 * the encrypted `users.email` column know about this application.
 */
function accountColumns(
	accounts: AccountDirectoryDefinition | undefined,
	environment: Readonly<Record<string, string | undefined>>,
) {
	if (!accounts) {
		return undefined;
	}

	let bound: ReturnType<AccountDirectoryDefinition['bindEmails']> | undefined;

	const read = () => {
		bound ??= accounts.bindEmails(environment);

		return bound;
	};

	const emails: DatabaseDefinition['accountEmails'] = {
		model: accounts.models.user,
		encrypted: accounts.encryptEmail,
		where: (email) => read().emailWhere(email),
	};

	return { read, emails };
}

/**
 * Every request of an application with tenancy needs a workspace, and production starts without
 * one. The check only informs, so a database it cannot read is left to the readiness checks.
 */
async function warnWithoutWorkspace(operations: PersistenceInvocation, logger: LogWriter) {
	try {
		const workspaces = await operations(
			{ kind: 'command', actor: { kind: 'system', policy: 'http.workspaces' } },
			({ database }) => database.execute({ text: 'SELECT id FROM tenant LIMIT 1', params: [] }),
		);

		if (!workspaces.length) {
			logger.warn(
				'This application has no workspace, so every request that needs one is refused. Create one with `bun strata workspace:create <slug>`.',
			);
		}
	} catch (error) {
		logger.debug('Could not look for a workspace at start.', { error });
	}
}

function notifications(
	mail: MailSender,
	settings: ApplicationSettings['notifications'],
	sent: ((recipient: Notifiable, notification: Notification) => void) | undefined,
): Notifications {
	const dispatcher = new NotificationDispatcher(
		mail,
		settings?.database ?? null,
		settings?.channels,
	);

	return Object.freeze({
		async send(recipient: Notifiable, notification: Notification) {
			await dispatcher.send(recipient, notification);
			sent?.(recipient, notification);
		},
	});
}

function composeApplication<A extends ApplicationAuthServices>(input: ComposedDefinition<A>) {
	if (!['none', 'rls'].includes(input.tenancy)) {
		throw new TypeError('Application tenancy must be none or rls.');
	}

	if (typeof input.auth?.create !== 'function') {
		throw bootRefusal(
			'defineAuth: accounts need a users "model" (for example model: User) and a guard in "guards".',
		);
	}

	const httpExtensions = Object.freeze({ ...input.http });

	for (const hook of ['beforeAuthentication', 'renderError'] as const) {
		if (httpExtensions[hook] !== undefined && typeof httpExtensions[hook] !== 'function') {
			throw new TypeError(`The HTTP ${hook} extension must be a function.`);
		}
	}

	const schema = composeEnvSchemas(
		frameworkEnvSchema,
		structuredClone(input.environmentSchema ?? {}),
	);

	const definition = Object.freeze({
		...input,
		http: httpExtensions,
		root: resolve(input.root),
		database: input.database ?? environmentDatabase,
		ensureDatabase:
			input.ensureDatabase ?? (input.database ? undefined : environmentProvisioning(input.tenancy)),
		auth: Object.freeze({
			...input.auth,
			apiTokenScheme: apiTokenScheme(input.auth.apiTokenScheme),
		}),
		publicTenancy: snapshotPublicTenancy(input.publicTenancy),
		register: snapshotRegistered(input.register ?? {}),
		outbox: Object.freeze({ ...input.outbox }),
	});

	const integrations = composeIntegrations(definition, definition.tenancy);

	// The application's own declarations win over the integrations' tables.
	const runtimeGrants = Object.freeze({
		...integrations.runtimeGrants,
		...definition.migrations?.runtimeGrants,
	});

	const customTenantResolver = definition.resolveTenant;

	const tenantResolver: NonNullable<AppDefinition<A>['resolveTenant']> =
		customTenantResolver ?? resolveTenant;

	const { register, root } = definition;

	let pendingModules: Promise<readonly AppModule[]> | undefined;

	/** The modules in their order; a failed load is tried again by the next call. */
	function loadModules(options: DiscoverOptions): Promise<readonly AppModule[]> {
		pendingModules ??= discover('modules', root, { ...options, register })
			.then((found) =>
				Object.freeze(
					values(found).sort((left, right) => (left.order ?? 100) - (right.order ?? 100)),
				),
			)
			.catch((error: unknown) => {
				pendingModules = undefined;
				throw error;
			});

		return pendingModules;
	}

	/** The application's models, then the account models it did not declare itself. */
	async function loadModels(options: DiscoverOptions) {
		const declared = values(await discover('models', root, { ...options, register }));

		return definition.accountModels?.(declared) ?? declared;
	}

	/**
	 * Everything the application declares, read and checked in one step: nothing is opened or
	 * migrated before every file has loaded.
	 */
	async function loadDeclarations(
		environment: Readonly<Record<string, string | undefined>>,
		warn: (message: string) => void,
		integrationJobs: readonly JobManifestEntry[],
	) {
		const options = { environment, register, warn };

		const models = await loadModels(options);

		const policies = values(await discover('policies', root, options));

		const providers = values(await discover('providers', root, options));

		const modules = await loadModules(options);

		const declaredBy = <T>(list: (module: AppModule) => readonly T[] | undefined): Found<T>[] =>
			modules.flatMap((module) =>
				(list(module) ?? []).map((value) => ({ value, location: `module "${module.name}"` })),
			);

		const listeners = [
			...values(
				await discover('listeners', root, {
					...options,
					more: declaredBy((module) => module.listeners),
				}),
			),
			...values(await discover('observers', root, options)),
		];

		const jobs = values(
			await discover('jobs', root, {
				...options,
				more: [
					...integrationJobs.map((value) => ({ value, location: 'an integration' })),
					...declaredBy((module) => module.jobs),
				],
				taken: new Map(SYSTEM_JOB_NAMES.map((name) => [name, 'the framework'])),
			}),
		);

		const [schedule] = values(await discover('schedule', root, options));

		const languages = values(await discover('languages', root, options));

		for (const message of await misplacedDirectories(root)) {
			warn(message);
		}

		return { models, policies, providers, modules, listeners, jobs, schedule, languages };
	}

	const {
		commands: migrations,
		migrateFromBoot,
		loadMigrations,
	} = composeMigrationCommands({
		directory: resolve(definition.root, definition.migrations?.directory ?? 'src/db/migrations'),
		allowMissingDirectory: definition.migrations?.directory === undefined,
		tenancy: definition.tenancy,
		scim: definition.auth.scimSchema === true,
		database: definition.database,
		ensureDatabase: definition.ensureDatabase,
		runtimeGrants,
		initializeLocalWorkspace: definition.migrations?.initializeLocalWorkspace,
		migrate: definition.migrate,
	});

	const buildRoutes = definition.routes ?? buildApplicationRoutes;

	/** Boots the application in `options.mode` (command when omitted) and returns that mode's result. */
	function boot<M extends BootMode = 'command'>(
		options?: BootstrapOptions & { readonly mode?: M },
	): Promise<BootstrappedAppFor<NoInfer<M>>>;
	function boot(options: BootstrapOptions = {}): Promise<BootstrappedApp> {
		return start(options);
	}

	/** Every failure of a boot leaves without the secrets it may quote. */
	async function start(
		options: BootstrapOptions,
		{
			inspection,
			environment,
		}: {
			inspection?: { details?: ApplicationInspection };
			environment?: ReturnType<typeof resolveBootEnvironment>;
		} = {},
	): Promise<BootstrappedApp> {
		const source = options.environment ?? process.env;

		let resolved = environment;

		try {
			resolved ??= resolveBootEnvironment(definition, source);

			return await assemble(options, resolved, inspection);
		} catch (error) {
			throw redacted(error, { ...source, ...resolved?.env });
		}
	}

	async function assemble(
		options: BootstrapOptions,
		environment: ReturnType<typeof resolveBootEnvironment>,
		inspection: { details?: ApplicationInspection } | undefined,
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
			cookies,
			config,
		} = resolveBootConfiguration(definition, environment, schema, options.mode === 'http');

		const unconfigured = unmetCapabilities(env, definition.auth.capabilities);

		// Serving HTTP needs every provider. Migrations, operator commands and workers do not.
		if (unconfigured && options.mode === 'http') {
			throw bootRefusal(unconfigured);
		}

		if (options.testing && (production || !selectedTestDatabase(env))) {
			throw new Error('Testing tools require a dedicated database chosen by useApplication().');
		}

		// The framework's own lines go to the logging buffer, whatever this token holds.
		if (options.testing?.services?.some(({ token }) => token === LOGGER_TOKEN)) {
			throw new TypeError(
				'testing.services cannot replace the logger. Capture log output with the logging.sink boot option.',
			);
		}

		const { mail: testMail, storage: testStorage } = options.testing ?? {};

		// Describing an application calls none of its factories: they may connect to services.
		const drivers = resolveApplicationDrivers(
			env,
			inspection
				? {}
				: {
						...definition,
						...(testMail ? { mail: () => testMail } : {}),
						...(testStorage ? { storage: () => testStorage } : {}),
					},
		);

		const testLog = options.testing?.log;

		const logging = createApplicationLogging(
			env,
			testLog ? { ...options.logging, sink: testLog, closeSink: false } : options.logging,
		);

		const logger = logging.logger;

		const authEvents = new AuthEvents(options.authEventLogger ?? logger);

		let invoke: PersistenceInvocation | undefined;

		// Account mail goes through whatever MAIL_TOKEN holds once services exist.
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

		// The runtime login cannot read `tenant`, so a slug is looked up as an id is.
		const workspaceBySlug = async (slug: string) => {
			const [workspace] = await invokeRequestTenancy(
				{ kind: 'command', actor: { kind: 'system', policy: 'tenant.resolve' } },
				({ database }) =>
					database.execute<{ id: number }>({
						text: 'SELECT id FROM tenant WHERE slug = $1',
						params: [slug],
					}),
			);

			return workspace?.id ?? null;
		};

		const tenantHosts = resolveApplicationPublicTenancy(
			config.appUrl,
			production,
			configuredTenancy,
			definition.tenantSubdomains ? workspaceBySlug : undefined,
		);

		const workspaceOrigin = createWorkspaceOrigin(config.appUrl, tenantHosts);

		const isolated = privileged
			? { connection: 'operations', token: createServiceToken<DatabaseSession>('app.operations') }
			: undefined;

		const requestTenantResolver = isolated
			? createPrivilegedTenantResolver(invokeRequestTenancy, customTenantResolver)
			: undefined;

		const assembleMode = profile.prepare(env);

		let databasePools!: NonNullable<MetricsRuntimeOptions['databasePools']>;

		const accountMail = createAccountMailDispatcher(run, logger, {
			maxPending: accountMailMaxPending(env),
			production,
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
					buildRoutes(dependencies, modules, {
						frontend: frontendMode,
						inspecting: inspection !== undefined,
					}),
				);

				if (definition.signIn === false) {
					assertNoSignInRoutes(getRouteInventory(routes));
				}

				if (auth.grantedAbilities) {
					assertGrantedAbilities(getRouteInventory(routes), auth.grantedAbilities, {
						tokens: Boolean(auth.config.tokenEnabled),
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
							accountMail,
							...(failedJobs ? { failedJobs: { ...failedJobs, observeReadOnly: observe() } } : {}),
							...(outbox ? { outbox: { ...outbox, observeReadOnly: observe() } } : {}),
						});
					}
				: undefined,
		});

		// Declarations load before auth: module abilities join the role abilities auth is created
		// with, and every model is composed before any connection, provisioning or migration.
		const declared = await loadDeclarations(
			env,
			(message) => logger.warn(message),
			integrations.jobs,
		);

		// Every mode: jobs, commands and mails speak the application's language too.
		installLanguages({
			files: declared.languages,
			setting: definition.language,
			cookies,
			logger,
		});

		const { modules } = declared;

		// A module's services are declared like the application's.
		const serviceDeclarations = [
			...declared.providers,
			...modules.flatMap((module) => module.providers ?? []),
		];

		const models = composeModuleModels(declared.models, modules);

		const auth = createBootAuth(definition, {
			modules,
			env,
			production,
			deferProviderSettings: options.mode !== 'http',
			authEvents,
			credentialAdmission: http.credentialAdmission,
			resolveTenant: requestTenantResolver,
			dispatchAccountMail: accountMail,
			runInTenant: createTenantRunner(run),
			mail: { send: (message) => mail.send(message) },
			workspaceOrigin,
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
				await assertOperationsDatabase(privileged, undefined, dbOptions);
			}
		}

		const inspectTenantSchema = createTenantSchemaCheck(env, runtimeGrants);

		const listeners = partitionListeners(declared.listeners);

		const listenerDeclarations = listeners.inProcess;

		const registeredModels = Object.freeze([...models, ...(options.persistence?.models ?? [])]);

		const catalog =
			definition.automaticModelCacheInvalidation === false
				? listenerDeclarations
				: [
						createModelCacheInvalidationEffects(
							modules,
							{ cache: CACHE_TOKEN, queue: QUEUE_TOKEN },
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

		const durableListeners = [...integrations.listeners, ...listeners.durable];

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

		let publisher!: BootstrappedApp['outbox'];

		let coordinator!: SqlOutbox;

		/** The route names are those of the container that the providers fill. */
		let routeOwner!: object;

		const url = routeUrls(() => routeOwner);

		const linkSettings: LinkSettings = Object.freeze({
			secret: auth.config.signatureSecret,
			appUrl: config.appUrl,
			linkMethod: (name: string) => linkMethod(routeOwner, name),
			...(definition.tenancy === 'rls' ? { workspaceOrigin } : {}),
		});

		const columns = accountColumns(definition.auth.accounts, env);

		const workspaces = createWorkspaceService({
			rls: definition.tenancy === 'rls',
			appUrl: config.appUrl,
			tenancy: tenantHosts,
			emailVerification: auth.config.emailVerification !== false,
			storedColumns: columns?.read,
		});

		// What URL_TOKEN holds once services exist: `url`, unless a test replaces it.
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
				cookies,
				features: {
					emailVerificationRequired: auth.config.emailVerification !== false,
					viewsEnabled: isViewsMode(frontendMode),
					sessionEnabled: auth.config.sessionEnabled,
					tokenEnabled: auth.config.tokenEnabled,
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
				scope.resolve(LOGGER_TOKEN);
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

				publisher = scope.resolve(OUTBOX_TOKEN);
				resolvedUrl = scope.resolve(URL_TOKEN);
				mail = scope.resolve(MAIL_TOKEN);

				return [
					{
						name: 'app.job-throttle',
						register({ container }) {
							container.set(JOB_THROTTLE_TOKEN, jobThrottle(container, responsePolicy));
						},
					},
					{
						name: 'app.listener-services',
						register({ container }) {
							listenerServices.attach(container);
						},
					},
					...createApplicationProviders({
						definition,
						root: definition.root,
						serving: profile.mode === 'http',
						jobs: declared.jobs,
						env,
						auth,
						cache: scope.resolve(CACHE_TOKEN),
						queue: {
							...frameworkQueue.capabilities,
							dispatcher: scope.resolve(QUEUE_TOKEN),
						},
						queueServices: scope.resolve(APPLICATION_QUEUE_SERVICES),
						events: scope.resolve(EVENTS_TOKEN),
						billing: scope.resolve(BILLING_TOKEN),
						webhooks: scope.resolve(APPLICATION_WEBHOOKS),
						storage: scope.resolve(STORAGE_TOKEN),
						registry: readyRegistry,
						appConfig: config,
						publicTenancy: tenantHosts,
						logger: scope.resolve(LOGGER_TOKEN),
					}),
					createApplicationDriverProvider({
						mail,
						storage: scope.resolve(STORAGE_TOKEN),
					}),
					{
						name: 'app.account-mail',
						register({ onCleanup }) {
							// The requests are over by then, and the mail driver is still open.
							onCleanup(() => accountMail.settled(), 'flush');
						},
					},
					{
						name: 'application.http-metrics',
						register({ container }) {
							container.set(CORE_HTTP_METRICS_TOKEN, scope.resolve(CORE_HTTP_METRICS_TOKEN));
						},
					},
					{
						name: 'app.outbox',
						register({ container }) {
							routeOwner = container;
							container.set(URL_TOKEN, resolvedUrl);
							container.set(LINKS_TOKEN, linkSettings);
							container.set(WORKSPACES_TOKEN, workspaces);
							container.set(OUTBOX_TOKEN, publisher);
						},
					},
					{
						name: 'app.policies',
						boot({ container }) {
							const registry = container.resolve(CORE_POLICY_REGISTRY_TOKEN);

							const registered = new Map<string, string>();

							for (const [owner, policies] of [
								['the application', declared.policies] as const,
								...modules.map(
									(module) => [`module "${module.name}"`, module.policies ?? []] as const,
								),
							]) {
								for (const Declared of policies) {
									const name = policyResourceName(Declared);

									const previous = registered.get(name);

									if (previous !== undefined) {
										throw new Error(
											`Policy resource "${name}" is registered by ${previous} and by ${owner}.`,
										);
									}

									registered.set(name, owner);
									registry.register(name, new Declared());
								}
							}

							if (inspection) {
								inspection.details = applicationInspection(
									models,
									new Set(registered.keys()),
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
								ENVIRONMENT_TOKEN,
								APPLICATION_INVOKE,
								NOTIFICATIONS_TOKEN,
								...serviceDeclarations.map((declaration) => declaration.token),
							]) {
								const selected = eraseServiceToken(token);

								if (container.has(selected)) {
									throw new Error(
										`Application service "${serviceTokenName(selected)}" is already provided by the framework or another provider.`,
									);
								}

								container.set(selected, scope.resolve(selected));
							}

							if (definition.throttles) {
								container.set(CORE_HTTP_THROTTLES_TOKEN, definition.throttles);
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
							...(inspection ? serviceDeclarations.map(describedOnly) : serviceDeclarations),
							...(options.services ?? []),
							...outbox.services,
							// One public token per framework service, so application services can depend
							// on them. The queue, event bus and logger declare theirs below.
							service(ENVIRONMENT_TOKEN, { create: () => env }),
							service(URL_TOKEN, { create: () => url }),
							service(LINKS_TOKEN, { create: () => linkSettings }),
							service(WORKSPACES_TOKEN, { create: () => workspaces }),
							service(LISTENER_SERVICES_TOKEN, {
								create: () => servicesOver(listenerServices.services.resolve),
							}),
							service(APPLICATION_INVOKE, {
								create: (): PersistenceInvocation => (envelope, work, invocation) =>
									handle.invoke(envelope, work, invocation),
							}),
							service(OUTBOX_TOKEN, {
								dependencies: [outbox.token],
								create: (outbox) => outbox.asPublisher(),
							}),
							service(MAIL_TOKEN, { create: () => drivers.mail }),
							service(NOTIFICATIONS_TOKEN, {
								dependencies: [MAIL_TOKEN],
								create: (mail) =>
									notifications(mail, definition.notifications, options.testing?.notified),
							}),
							...createApplicationServices(env, run, definition.root, {
								operations: isolated && operations,
								resolveTenant: tenantResolver,
								config: serviceConfig,
								logging,
								storage: drivers.storage,
								billing: integrations.billing,
								plans: integrations.plans,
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
												await database.execute({ text: OPERATIONS_TENANT_ACCESS_SQL, params: [] });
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
												return 'The health check of defineApplication returned false.';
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
							// A command boot converts the stored form, so it is not refused. Under RLS
							// only the operations role reads accounts across workspaces.
							...(inspection ||
							!definition.auth.accounts ||
							(definition.tenancy === 'rls' && !privileged) ||
							(options.mode ?? 'command') === 'command'
								? []
								: [
										createStoredEmailReadiness(
											privileged ? ISOLATED_DATABASE_MANAGER_TOKEN : DATABASE_MANAGER_TOKEN,
											() =>
												definition.auth.accounts?.encryptEmail
													? resolveFieldEncryptionKeyring(env)?.keyring
													: undefined,
											logger,
										),
									]),
							...catalog.flatMap((declaration) => declaration.services),
							...createDatabaseBindings({
								default: 'main',
								connections: privileged
									? { main: dbOptions, operations: privileged }
									: { main: dbOptions },
								isolated,
								preparation: [outbox.token],
								models: registeredModels,
								accountEmails: columns?.emails,
								fieldKeys: () => resolveFieldEncryptionKeyring(env)?.keyring,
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

		// Only the operations role reads the workspaces; a server without it says nothing.
		if (options.mode === 'http' && definition.tenancy === 'rls' && isolated) {
			await warnWithoutWorkspace(operations, logger);
		}

		// Provider setup publishes the outbox and the boot phase assembles routes.
		try {
			const queue = context.container.resolve(QUEUE_TOKEN);

			// The framework binds its replayer; a provider that replaces the queue may rebind it.
			const queueCapabilities = effectiveQueueCapabilities(
				frameworkQueue,
				queue,
				context.container.resolve(CORE_FAILED_JOB_REPLAYER_TOKEN),
			);

			const services = createModuleServices(context.dependencies);

			const linking = Object.freeze({
				target: (workspaceId: number, mechanism: 'oidc' | 'saml') =>
					auth.config.enterpriseLinkTarget?.(workspaceId, mechanism),
				events: authEvents,
			});

			const fields = modeAssembly.fields({
				outbox: coordinator,
				operations: isolated ? operations : undefined,
			});

			return {
				application: handle.application,
				...(options.testing
					? {
							testTools: Object.freeze({
								environment: env,
								invoke: run,
								operations: isolated ? operations : undefined,
								resolveTenant: tenantResolver,
								accounts: definition.auth.accounts,
								auth,
								outbox: coordinator,
								accountMailSent: accountMail.settled,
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
							commandScope: createCommandScope({
								linking,
								environment: env,
								invoke: context.invoke,
								accounts: definition.auth.accounts,
								resolveTenant: requestTenantResolver,
								operations: isolated && operations,
							}),
							seed: createSeedRunner({
								linking,
								environment: env,
								invoke: context.invoke,
								rls: !!isolated,
								accounts: definition.auth.accounts,
								services,
								resolveTenant: requestTenantResolver,
							}),
							schedule: async () => {
								const schedule = createAppSchedule({
									environment: env,
									invoke: context.invoke,
									operations: fields.operations,
									auditExport,
									// Accounts keep expiring credentials, which only this task removes.
									authCredentialPruning: definition.accountModels
										? {
												invoke: fields.operations ?? context.invoke,
												tables: [
													'auth_one_time_tokens',
													'sessions',
													'api_tokens',
													'auth_passkey_challenges',
												],
											}
										: undefined,
								});

								for (const owner of [...modules, { schedule: declared.schedule }]) {
									// Called on its owner, so a module's schedule can read `this`.
									await owner.schedule?.(schedule, services);
								}

								return schedule;
							},
						}
					: fields),
			};
		} catch (error) {
			await handle.application.stop({ reason: 'STARTUP_FAILED' });
			throw error;
		}
	}

	/** Compile the application route inventory without acquiring a transport or probing live data. */
	async function inspectRoutes(environment: NonNullable<BootstrapOptions['environment']>) {
		const snapshot = Object.freeze({ ...environment });

		const inspection: { details?: ApplicationInspection } = {};

		const app = await start({ mode: 'command', environment: snapshot }, { inspection });

		try {
			return { inventory: getRouteInventory(app.routes), details: inspection.details };
		} finally {
			await app.context.dispose();
		}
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
	 * The part of `checkEnvironment` that needs the model files: a boot refuses a model with
	 * encrypted columns when the keyring is missing.
	 */
	async function checkModelKeys(environment: Readonly<Record<string, string | undefined>>) {
		const resolved = resolveBootEnvironment(definition, environment);

		if (resolveFieldEncryptionKeyring(resolved.env)) {
			return;
		}

		const options = { environment };

		const encrypted = composeModuleModels(
			await loadModels(options),
			await loadModules(options),
		).find((model) => (isModelClass(model) ? modelEncryptedColumns(model) : model.table.encrypted));

		if (encrypted) {
			throw bootRefusal(
				`Set KMS_ENCRYPTION_KEYRING: the ${String(Reflect.get(encrypted, 'name'))} model declares encrypted columns.`,
			);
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

		const options = { environment };

		const models = Object.freeze([
			...composeModuleModels(await loadModels(options), await loadModules(options)),
		]);

		const { createBunSqlPool } = await import('#core/database/bunSql');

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
			boot: () => start({ migrate: false, mode: 'command' }, { environment: snapshot }),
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
							owner?: string,
						) => createWorkspace(accountCommandOptions(accounts, environment), slug, owner),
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
		});

	return Object.freeze({
		boot,
		loadModules,
		checkEnvironment,
		checkModelKeys,
		inspectRoutes,
		migrations: Object.freeze({ ...migrations, readModels }),
		accountCommands,
		/** `strata encryption:rotate`: every encrypted column of the registered models. */
		rotateEncryption: (environment: Readonly<Record<string, string | undefined>>) => {
			const snapshot = resolveBootEnvironment(definition, environment);

			return rotateEncryption({
				environment: snapshot.env,
				boot: () => start({ migrate: false, mode: 'command' }, { environment: snapshot }),
				rls: definition.tenancy === 'rls',
				mfa: accounts?.schema.mfa === true,
				webhooks: definition.webhooks === true,
			});
		},
		/** The account directory, for seeds and scripts that write accounts. */
		accounts: definition.auth.accounts,
	});
}

/** What `migrations.readModels` of `defineApplication` hands its callback. */
export interface RegisteredModels {
	readonly models: NonNullable<DatabaseDefinition['models']>;
	execute<Row>(query: { text: string; params: unknown[] }): Promise<readonly Row[]>;
}

/** What `strata auth:provision-admin` and the other account commands run. */
export interface AccountCommands {
	/** Tenancy applications provision the first admin into an existing tenant. */
	readonly tenantRequired: boolean;
	readonly createWorkspace?: (
		slug: string,
		environment: Readonly<Record<string, string | undefined>>,
		/** The email of the account that becomes the owner. */
		owner?: string,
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
}

export type { MigrationCommands };
export { initialAdminRefusalMessage } from '../accountCommands';

/**
 * The capabilities of the queue bound to QUEUE_TOKEN. Job control stays on the framework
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
	const factory: typeof buildApplicationRoutes = (dependencies, modules, options) =>
		buildApplicationRoutes(
			dependencies,
			[...modules, { name: 'application', routes: api, webRoutes: web }],
			options,
		);

	routeFactoryAbilities.set(factory, resourceTokenAbilities(api));

	return factory;
}

/** What `defineApplication` reads from an `applicationRoutes` factory before any route is built. */
const routeFactoryAbilities = new WeakMap<object, readonly string[]>();

/** `rateLimited` counts in the throttle store of the HTTP kernels, under the same namespace. */
function jobThrottle(
	container: AppDependencies['container'],
	{ namespace, memoryThrottle }: NonNullable<HttpPersistenceOptions['responsePolicy']>,
): Pick<ThrottleStore, 'attempt'> {
	return Object.freeze({
		attempt: (key, attempt) =>
			container
				.resolve(CORE_HTTP_THROTTLE_STORE_TOKEN)
				.resolve(throttleStoreFactory(container, memoryThrottle))
				.attempt(`${namespace}:${key}`, { ...attempt, scope: `${namespace}:${attempt.scope}` }),
	} satisfies Pick<ThrottleStore, 'attempt'>);
}

/** The declaration an inspection registers: its token, without ever constructing the service. */
function describedOnly(declaration: ServiceDeclaration): ServiceDeclaration {
	return declaration.kind === 'factory' || declaration.kind === 'resource'
		? service(eraseServiceToken(declaration.token), {
				lifetime: declaration.lifetime,
				create: () => ({}),
			})
		: declaration;
}

export function buildApplicationRoutes(
	dependencies: import('../contracts').AppDependencies,
	modules: readonly AppModule[],
	options: { frontend: FrontendMode; inspecting?: boolean },
): AppRouteMap {
	const views = isViewsMode(options.frontend);

	return buildModuleRoutes(dependencies, {
		modules,
		surfaces: views ? ['web', 'api'] : ['api'],
		inspecting: options.inspecting,
	});
}
