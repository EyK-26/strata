/** Phase 1 of a boot: its settings, its drivers and every refusal that needs no connection. */

import { resolve } from 'node:path';

import { resolveAuditExportConfig } from '#core/audit/exportAuditLogs';
import { intendedUrlCookieOptionsFromEnvironment } from '#core/auth/intendedUrlCookie';
import { displayableValue, validateEnv } from '#core/config/envSchema';
import { LOGGER_TOKEN } from '#core/contracts/serviceTokens';
import {
	createDeferredServices,
	createServiceToken,
	type ServiceResolver,
} from '#core/contracts/token';
import type { DatabaseDefinition } from '#core/database/bindings';
import type { DatabaseSession } from '#core/database/session';
import { cookieJarOptionsFromEnvironment } from '#core/http/cookieJar';
import { flashSessionOptionsFromEnvironment } from '#core/http/flashSession';
import type { BufferedLogSink, LogWriter } from '#core/logging/logger';
import { resolveQueueConfig, resolveQueueRuntimeConfig } from '#core/queue/queueConfig';
import { isProductionEnv } from '#core/runtime/appEnv';
import { isViewsMode, parseFrontendMode } from '#core/runtime/frontendMode';
import { AuthEvents } from '#core/security/securityEvents';
import { resolveStorageConfig } from '#core/storage/storage';
import { resolveTracingEndpoint } from '#core/tracing/tracingMiddleware';
import type { WorkspaceSelection } from '#core/workspace/publicWorkspaceHost';
import type { WorkspaceResolver } from '#core/workspace/requestWorkspace';

import {
	accountMailMaxPending,
	createAccountMailDispatcher,
	type ObservedAccountMailDispatcher,
} from '../auth/mailDispatcher';
import { bootRefusal } from '../bootRefusal';
import { cacheStoreOptionsFromEnvironment } from '../cacheStoreOptions';
import { resolveDatabaseOptions } from '../databaseCommands';
import { resolveHttpResponsePolicy } from '../httpResponsePolicy';
import { resolveOperationsDatabase } from '../operationsDatabase';
import { assertRuntimeConnection, suppliedEnvironment } from '../resolvedDatabase';
import { assertProductionSecrets } from '../secretsGuard';
import { assertTestMigrationLogin, selectedTestDatabase } from '../testDatabase';
import { createWorkspaceOrigin, type WorkspaceOrigin } from '../workspaceOrigin';
import { createPrivilegedWorkspaceResolver } from '../workspaceResolution';

import type { BootMode, BootstrapOptions } from './boot';
import { selectedCapabilities, unmetCapabilities } from './capabilities';
import { loadApplicationConfig } from './config';
import { resolveApplicationDrivers, validateApplicationDriverSettings } from './drivers';
import { createApplicationLogging } from './logging';
import { type ApplicationPersistence, createApplicationPersistence } from './persistence';
import { bootProfile } from './profiles';
import type { BootDefinition, ResolvedDefinition } from './resolvedDefinition';
import { createWorkspaceHosts, resolveApplicationHostname } from './workspaceHosts';

/** The definition's defaults under what the caller supplied, and its choices over it. */
export function resolveBootEnvironment(
	definition: Pick<BootDefinition, 'name' | 'frontend'>,
	environment: Readonly<Record<string, string | undefined>>,
) {
	const supplied = suppliedEnvironment(environment);

	// The definition chooses these; the framework reads them from the snapshot. Its name is
	// only the default of the application's.
	const env: Readonly<Record<string, string | undefined>> = Object.freeze({
		APP_NAME: definition.name,
		APP_KEY_PREFIX: definition.name,
		...supplied,
		FRONTEND_MODE: definition.frontend,
	});

	return { env, supplied, production: isProductionEnv(env) };
}

export type BootEnvironment = ReturnType<typeof resolveBootEnvironment>;

/**
 * The most connections of the operations login in a server, which looks up the workspace of a
 * request and reads metrics with them. Workers and commands do their work with that login.
 */
const SERVER_OPERATIONS_POOL_MAX = 5;

/** Every setting a boot reads, checked; `checkEnvironment` runs this without booting. */
export function resolveBootConfiguration(
	definition: ResolvedDefinition,
	environment: BootEnvironment,
	/** Whether this boot serves HTTP, so a selected provider must be configured. */
	servesHttp: boolean,
) {
	const { env, supplied, production } = environment;

	const { schema } = definition;

	// Validate the full typed environment before interpreting its production settings.
	const validated = validateEnv(schema, env);

	assertProductionSecrets(env, {
		declaredSecrets: Object.fromEntries(
			Object.entries(validated).filter(([name]) => schema[name]?.secret),
		),
		csrf: definition.accounts.session !== false || env.FRONTEND_MODE === 'react',
		// Account mails hold signed links.
		signedUrls: definition.signIn,
		accounts: selectedCapabilities(env, definition.accounts.capabilities) ?? {},
		providerSettings: servesHttp ? 'required' : 'deferred',
		billing: Boolean(definition.billing),
		webhooks: definition.webhooks === true,
		customMail: definition.mail !== undefined,
		customStorage: definition.storage !== undefined,
		auth: definition.signIn,
		workspaces: definition.workspaces,
	});

	const frontendMode = parseFrontendMode(env.FRONTEND_MODE);

	if (supplied.FRONTEND_MODE && supplied.FRONTEND_MODE !== definition.frontend) {
		const shown = displayableValue(supplied.FRONTEND_MODE);

		throw new TypeError(
			`FRONTEND_MODE${shown === undefined ? '' : `=${JSON.stringify(shown)}`} does not match the application's frontend "${definition.frontend}".`,
		);
	}

	// Every deterministic setting is resolved here, before provisioning or migrations, and the
	// services, routes and HTTP transport are built from these values rather than re-reading.
	const serviceConfig = resolveApplicationServiceConfig(
		env,
		definition.root,
		definition.cache.workspaceScoped ?? definition.workspaces,
	);

	const responsePolicy = resolveHttpResponsePolicy(env);

	const intendedUrl = intendedUrlCookieOptionsFromEnvironment(env);

	const flash = isViewsMode(frontendMode) ? flashSessionOptionsFromEnvironment(env) : undefined;

	// Exporters are created when the application starts; their endpoints are checked now.
	resolveTracingEndpoint(env);
	resolveAuditExportConfig(env);

	const config = loadApplicationConfig(env);

	const hostname = resolveApplicationHostname(config.appUrl, {
		production,
		subdomains: definition.workspaceOptions.subdomains === true,
	});

	const dbOptions = resolveDatabaseOptions(env);

	const testUrl = selectedTestDatabase(env);

	if (testUrl) {
		assertTestMigrationLogin(testUrl, env);
	}

	assertRuntimeConnection(env, dbOptions, definition.workspaces);

	const privileged = resolveOperationsDatabase(
		env,
		servesHttp
			? { ...dbOptions, max: Math.min(dbOptions.max, SERVER_OPERATIONS_POOL_MAX) }
			: dbOptions,
		definition.workspaces,
	);

	validateApplicationDriverSettings(env, definition);

	return {
		dbOptions,
		privileged,
		production,
		env,
		frontendMode,
		serviceConfig,
		responsePolicy,
		intendedUrl,
		flash,
		cookies: cookieJarOptionsFromEnvironment(env),
		config,
		/** The hostname of APP_URL, where it decides which workspace a request is for. */
		hostname,
	};
}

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
	workspaceScoped: boolean,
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
		cacheOptions: cacheStoreOptionsFromEnvironment(env, workspaceScoped),
		redisUrl: env.REDIS_URL,
	});
}

/** One boot, as it was asked for. */
export interface BootRequest {
	readonly definition: ResolvedDefinition;
	readonly options: BootstrapOptions;
	readonly environment: BootEnvironment;
	/** Describes the application: opens nothing and calls none of its factories. */
	readonly inspecting?: boolean;
}

/** What a boot knows before it reads one file of the application. */
export interface Configured extends ReturnType<typeof resolveBootConfiguration> {
	readonly definition: ResolvedDefinition;
	readonly options: BootstrapOptions;
	readonly mode: BootMode;
	readonly inspecting: boolean;
	/** The settings and packages a selected capability lacks; a boot that serves HTTP refuses. */
	readonly unmetCapabilities: string | undefined;
	readonly drivers: ReturnType<typeof resolveApplicationDrivers>;
	readonly logging: ReturnType<typeof createApplicationLogging>;
	readonly logger: LogWriter;
	readonly authEvents: AuthEvents;
	readonly assembleMode: ReturnType<ReturnType<typeof bootProfile>['prepare']>;
	/** The application's services by token, which exist from the moment it has started. */
	readonly container: ReturnType<typeof createDeferredServices>;
	readonly services: ServiceResolver;
	readonly persistence: ApplicationPersistence;
	/** The second connection of an application with workspaces, and its session. */
	readonly operationsDatabase: DatabaseDefinition['operations'];
	readonly workspaceHosts: WorkspaceSelection | undefined;
	readonly workspaceOrigin: WorkspaceOrigin;
	/** Reads a workspace by its id before a request has one. */
	readonly requestWorkspace: WorkspaceResolver | undefined;
	readonly accountMail: ObservedAccountMailDispatcher;
}

function assertTestTools(options: BootstrapOptions, configuration: BootEnvironment): void {
	if (!options.testing) {
		return;
	}

	if (configuration.production || !selectedTestDatabase(configuration.env)) {
		throw new Error('Testing tools require a dedicated database chosen by useApplication().');
	}

	// The framework's own lines go to the logging buffer, whatever this token holds.
	if (options.testing.services?.some(({ token }) => token === LOGGER_TOKEN)) {
		throw new TypeError(
			'testing.services cannot replace the logger. Capture log output with logging.sink in defineApplication.',
		);
	}
}

/** The drivers a boot sends mail and stores files with. */
function bootDrivers(
	definition: ResolvedDefinition,
	env: BootEnvironment['env'],
	testing: BootstrapOptions['testing'] = {},
) {
	const { mail, storage } = testing;

	return resolveApplicationDrivers(env, {
		...definition,
		...(mail ? { mail: () => mail } : {}),
		...(storage ? { storage: () => storage } : {}),
	});
}

export function configure(
	{ definition, options, environment, inspecting = false }: BootRequest,
	logSink: BufferedLogSink,
): Configured {
	const mode = options.mode ?? 'command';

	const configuration = resolveBootConfiguration(definition, environment, mode === 'http');

	const { config, env, hostname, privileged, production } = configuration;

	const unmet = unmetCapabilities(env, definition.accounts.capabilities);

	// Serving HTTP needs every provider. Migrations, operator commands and workers do not.
	if (unmet && mode === 'http') {
		throw bootRefusal(unmet);
	}

	assertTestTools(options, environment);

	const assembleMode = bootProfile(mode).prepare(env);

	// Describing an application calls none of its factories: they may connect to services.
	const drivers = inspecting
		? resolveApplicationDrivers(env, {})
		: bootDrivers(definition, env, options.testing);

	const logging = createApplicationLogging(env, logSink);

	const { logger } = logging;

	const container = createDeferredServices(
		'Application services are unavailable until the application has started.',
	);

	const { services } = container;

	const persistence = createApplicationPersistence(services, logger, privileged !== undefined);

	const workspaceHosts = createWorkspaceHosts({
		hostname,
		workspaces: definition.workspaceOptions,
		environment: env,
		invoke: persistence.workspaceLookup,
	});

	return Object.freeze({
		...configuration,
		definition,
		options,
		mode,
		inspecting,
		unmetCapabilities: unmet,
		drivers,
		logging,
		logger,
		authEvents: new AuthEvents(definition.logging?.authEvents ?? logger),
		assembleMode,
		container,
		services,
		persistence,
		operationsDatabase: privileged && {
			connection: privileged,
			token: createServiceToken<DatabaseSession>('app.operations'),
		},
		workspaceHosts,
		workspaceOrigin: createWorkspaceOrigin(config.appUrl, workspaceHosts),
		requestWorkspace:
			privileged &&
			createPrivilegedWorkspaceResolver(
				persistence.workspaceLookup,
				definition.workspaceOptions.resolve,
			),
		accountMail: createAccountMailDispatcher(persistence.run, logger, {
			maxPending: accountMailMaxPending(env),
			production,
		}),
	});
}
