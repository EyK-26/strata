import { join, resolve } from 'node:path';

import type { PersistenceInvocation, SelectedSession } from '#core/contracts/persistence';
import type { ServiceDeclaration } from '#core/contracts/services';
import { type ApplicationThrottles, validateThrottles } from '#core/http/throttleMiddleware';
import type { MailDriver } from '#core/mail/mailer';
import { findApplicationRoot } from '#core/runtime/appEnv';
import type { AuthEventLogger } from '#core/security/securityEvents';
import type { PostgresRuntimeGrants } from '#core/tenant/enableTenantRls';
import type { TenantContext } from '#core/tenant/tenantContext';

import { type AuthDefinition, composeDefinedAccounts } from '../auth/definedAccounts';
import { bootRefusal } from '../bootRefusal';
import type { AppModule } from '../contracts';
import { importApplicationFile, type RegisteredDeclarations } from '../discovery';
import { defineRoutes, readDefinition } from '../router/define';

import {
	applicationRoutes,
	type ApplicationSettings,
	type BootMode,
	type BootstrapOptions,
	type BootstrappedApp,
	type BootstrappedAppFor,
	composeDefinition,
	type PublicTenancyFactory,
} from './compose';
import type { ApplicationLoggingOptions } from './logging';
import { NO_AUTH } from './noAuth';

type Environment = Readonly<Record<string, string | undefined>>;

/** How the application finds a request's workspace, which signed-in accounts must be members of. */
export interface ApplicationTenants {
	/**
	 * Serve each workspace at `<slug>.<APP_URL host>`; the APP_URL host itself is workspace 1.
	 * Needs `tenancy: 'rls'`.
	 */
	readonly subdomains?: boolean;
	/**
	 * Custom domains: the workspace a hostname serves. Null falls through to `subdomains`, and
	 * without it answers 403. With neither, production serves workspace 1 on the APP_URL host.
	 */
	readonly publicHost?: (
		host: string,
		options: { readonly environment: Environment; readonly invoke: PersistenceInvocation },
	) => Promise<number | null>;
	/**
	 * Tenant metadata for SCIM, jobs and durable delivery. It replaces the built-in lookup, so it
	 * also owns refusing a suspended workspace.
	 */
	readonly resolve?: (database: SelectedSession, id: number) => Promise<TenantContext | null>;
}

export interface ApplicationInput<
	A extends AuthDefinition | undefined,
> extends ApplicationSettings {
	/** The default of APP_NAME and APP_KEY_PREFIX: lower-case letters, digits and hyphens. */
	readonly name: string;
	/** `react` renders pages on the server; omitted, the application is an API. */
	readonly frontend?: 'react';
	/** `rls` isolates workspaces with row-level security; omitted, there is one workspace. */
	readonly tenancy?: 'rls';
	/** Accounts and sign-in; without it no route may ask for a signed-in user. */
	readonly auth?: A;
	readonly routes?: {
		readonly api?: NonNullable<AppModule['routes']>;
		readonly web?: NonNullable<AppModule['webRoutes']>;
	};
	/** True, or the collectors to register, exposes metrics. */
	readonly metrics?: boolean | NonNullable<BootstrapOptions['runtimeMetrics']>;
	readonly logging?: ApplicationLoggingOptions & { readonly authEvents?: AuthEventLogger };
	readonly tenants?: ApplicationTenants;
	readonly outbox?: {
		readonly maxAttempts?: number;
		/** The first delay; it doubles after each failure. */
		readonly retryDelayMs?: number;
	};
	readonly cache?: {
		/** Partition the cache by workspace; on by default under RLS. */
		readonly tenantScoped?: boolean;
		/** Forget a model's cached reads when it is written; on by default. */
		readonly invalidateOnModelWrite?: boolean;
	};
	/**
	 * The application's own route throttles by name, and `api.quota` to decide each caller's
	 * attempt limit on the API.
	 */
	readonly throttles?: ApplicationThrottles;
	/** RLS: the runtime role's privileges on the application's own tables. */
	readonly runtimeGrants?: PostgresRuntimeGrants;
}

/** What `defineApplication` returns, and `src/app.ts` exports by default. */
export type ApplicationDefinition<
	A extends AuthDefinition | undefined = AuthDefinition | undefined,
> = Readonly<ApplicationInput<A>>;

const DEFINITIONS = new WeakSet<object>();

function defineApplication<const A extends AuthDefinition | undefined = undefined>(
	input: ApplicationInput<A>,
): ApplicationDefinition<A> {
	if (typeof input.name !== 'string' || !/^[a-z][a-z0-9-]*$/.test(input.name)) {
		throw new TypeError(
			`defineApplication: "name" must be lower-case letters, digits and hyphens, starting with a letter; got ${JSON.stringify(input.name)}.`,
		);
	}

	for (const [key, expected] of [
		['frontend', 'react'],
		['tenancy', 'rls'],
	] as const) {
		if (input[key] !== undefined && input[key] !== expected) {
			throw new TypeError(
				`defineApplication: "${key}" is ${JSON.stringify(expected)} or left out.`,
			);
		}
	}

	// Row-level security isolates what the signed-in user may see, so it needs accounts.
	if (input.tenancy === 'rls' && input.auth === undefined) {
		throw new TypeError('defineApplication: "tenancy" needs "auth".');
	}

	if (
		input.language !== undefined &&
		typeof input.language !== 'string' &&
		typeof input.language !== 'function'
	) {
		throw new TypeError('defineApplication: "language" must be a language tag or a function.');
	}

	const web = input.routes?.web;

	if (input.frontend !== 'react' && web && readDefinition(web).length > 0) {
		throw new TypeError(
			'defineApplication: "routes.web" holds pages, so it needs "frontend: \'react\'"; put API routes in "routes.api".',
		);
	}

	if (input.tenants?.subdomains && input.tenancy !== 'rls') {
		throw new TypeError('defineApplication: "tenants.subdomains" needs "tenancy: \'rls\'".');
	}

	const definition = Object.freeze({
		...input,
		throttles: input.throttles === undefined ? undefined : validateThrottles(input.throttles),
	});

	DEFINITIONS.add(definition);

	return definition;
}

const APPLICATION_ENTRY = 'src/app.ts';

function assertDefinition(app: unknown): asserts app is ApplicationDefinition {
	if (typeof app !== 'object' || app === null || !DEFINITIONS.has(app)) {
		throw bootRefusal(
			`Expected the value of defineApplication(). Export it by default from ${APPLICATION_ENTRY}.`,
		);
	}
}

const ACCOUNTS = new WeakMap<object, ReturnType<typeof composeDefinedAccounts>>();

/** Composed once per definition, so that every boot and `accountsOf` share one account token. */
function definedAccounts(app: ApplicationDefinition, auth: AuthDefinition) {
	let accounts = ACCOUNTS.get(app);

	if (!accounts) {
		accounts = composeDefinedAccounts(auth, {
			tenancy: app.tenancy ?? 'none',
			frontend: app.frontend ?? 'api',
		});
		ACCOUNTS.set(app, accounts);
	}

	return accounts;
}

const NO_ROUTES = defineRoutes({});

/** A boot that returns what its mode names. */
export type ApplicationBoot = <M extends BootMode = 'command'>(
	options?: ApplicationBootOptions<M>,
) => Promise<BootstrappedAppFor<NoInfer<M>>>;

function bootOf(start: (options: BootstrapOptions) => Promise<BootstrappedApp>): ApplicationBoot {
	function boot<M extends BootMode = 'command'>(
		options?: ApplicationBootOptions<M>,
	): Promise<BootstrappedAppFor<NoInfer<M>>>;
	function boot(options: ApplicationBootOptions<BootMode> = {}): Promise<BootstrappedApp> {
		const { root: _root, ...selected } = options;

		return start(selected);
	}

	return boot;
}

/** The internal composition of one definition at one root. */
function compose(app: ApplicationDefinition, root: string) {
	const { publicHost, subdomains, resolve: resolveTenant } = app.tenants ?? {};

	const { authEvents, ...logging } = app.logging ?? {};

	const settings = {
		root,
		name: app.name,
		frontend: app.frontend ?? 'api',
		tenancy: app.tenancy ?? 'none',
		billing: app.billing,
		webhooks: app.webhooks,
		mail: app.mail,
		storage: app.storage,
		metrics: Boolean(app.metrics),
		health: app.health,
		http: app.http,
		environmentSchema: app.environmentSchema,
		notifications: app.notifications,
		tenantScopedCache: app.cache?.tenantScoped,
		outbox: app.outbox,
		throttles: app.throttles,
		automaticModelCacheInvalidation: app.cache?.invalidateOnModelWrite,
		register: app.register,
		language: app.language,
		resolveTenant,
		tenantSubdomains: subdomains === true,
		createPublicTenancy:
			publicHost &&
			(({ environment, invoke }: Parameters<PublicTenancyFactory>[0]) => ({
				resolveTenantId: (host: string) => publicHost(host, { environment, invoke }),
			})),
		migrations: {
			runtimeGrants: app.runtimeGrants,
			initializeLocalWorkspace: app.tenancy === 'rls',
		},
		routes: applicationRoutes({
			api: app.routes?.api ?? NO_ROUTES,
			web: app.routes?.web ?? NO_ROUTES,
		}),
	} as const;

	const composed =
		app.auth === undefined
			? composeDefinition({ ...settings, auth: NO_AUTH, signIn: false })
			: composeDefinition({ ...settings, auth: app.auth }, definedAccounts(app, app.auth));

	const defaults: BootstrapOptions = {
		migrate: false,
		logging: app.logging && logging,
		authEventLogger: authEvents,
		runtimeMetrics: typeof app.metrics === 'object' ? app.metrics : undefined,
	};

	return Object.freeze({
		root,
		definition: app,
		/** `bootApplication` for this root. */
		boot: bootOf((options) => composed.boot({ ...defaults, ...options })),
		checkEnvironment: composed.checkEnvironment,
		checkModelKeys: composed.checkModelKeys,
		inspectRoutes: composed.inspectRoutes,
		migrations: composed.migrations,
		accountCommands: composed.accountCommands,
		rotateEncryption: composed.rotateEncryption,
		loadModules: composed.loadModules,
	});
}

/** What the CLI, scripts and tools run for one application. */
export type ComposedApplication = ReturnType<typeof compose>;

export interface ApplicationBootOptions<M extends BootMode = 'command'> {
	/** What the boot starts; a command boot starts no transport. */
	readonly mode?: M;
	/** The directory holding `src`; by default, the one above the working directory. */
	readonly root?: string;
	/** The complete environment of this boot; by default the process's. */
	readonly environment?: Environment;
	/** Apply pending migrations first. */
	readonly migrate?: boolean;
	/** Test tools, in a test database only. */
	readonly testing?: {
		readonly mail?: MailDriver;
		/** Told each notification after it was delivered. */
		readonly notified?: (
			recipient: import('#core/notifications/types').Notifiable,
			notification: import('#core/notifications/notification').Notification,
		) => void;
		/** Receives the log instead of the process streams. */
		readonly log?: import('#core/logging/logger').LogSink;
		readonly storage?: import('#core/storage/storage').StorageDriver;
		/** Replace a registered service by its token. */
		readonly services?: readonly ServiceDeclaration[];
	};
}

const COMPOSED = new WeakMap<object, Map<string, ComposedApplication>>();

/** The root a programmatic call without one refers to: this definition must be its entry. */
async function ownRoot(app: ApplicationDefinition, environment: Environment): Promise<string> {
	const root = findApplicationRoot(process.cwd());

	const entry: unknown =
		root && (await importApplicationFile(root, APPLICATION_ENTRY, environment)).default;

	if (root === undefined || entry !== app) {
		throw bootRefusal(
			`Pass "root", the directory that holds ${APPLICATION_ENTRY}: no ${APPLICATION_ENTRY} above ${process.cwd()} exports this application by default.`,
		);
	}

	return root;
}

/** What a boot reads from the root unless `register` lists it. */
const DISCOVERED_AT_BOOT = [
	'models',
	'policies',
	'jobs',
	'listeners',
	'observers',
	'providers',
	'modules',
	'schedule',
	'languages',
] as const satisfies readonly (keyof RegisteredDeclarations)[];

/** A root without src/app.ts holds nothing to discover, which would otherwise pass unnoticed. */
async function assertRoot(app: ApplicationDefinition, root: string): Promise<void> {
	if (await Bun.file(join(root, APPLICATION_ENTRY)).exists()) {
		return;
	}

	const unlisted = DISCOVERED_AT_BOOT.filter((kind) => app.register?.[kind] === undefined);

	if (unlisted.length > 0) {
		throw bootRefusal(
			`No ${APPLICATION_ENTRY} in ${root}, so nothing can be discovered there. Pass "root", the directory that holds it, or list ${unlisted.join(', ')} under "register" in defineApplication.`,
		);
	}
}

/**
 * The application at `root`, ready to boot, check and migrate. Nothing is read or opened until
 * one of its methods runs.
 */
async function buildApplication(
	app: ApplicationDefinition,
	options: { readonly root?: string; readonly environment?: Environment } = {},
): Promise<ComposedApplication> {
	assertDefinition(app);

	const root =
		options.root === undefined
			? await ownRoot(app, options.environment ?? {})
			: resolve(options.root);

	await assertRoot(app, root);

	const composed = COMPOSED.get(app) ?? new Map<string, ComposedApplication>();

	COMPOSED.set(app, composed);
	let application = composed.get(root);

	if (!application) {
		application = compose(app, root);
		composed.set(root, application);
	}

	return application;
}

/** Boot the application: in command mode unless `mode` says otherwise, without migrating. */
async function bootApplication<M extends BootMode = 'command'>(
	app: ApplicationDefinition,
	options: ApplicationBootOptions<M> = {},
): Promise<BootstrappedAppFor<NoInfer<M>>> {
	return (await buildApplication(app, options)).boot<M>(options);
}

/** The account directory and account service token of the application. */
function accountsOf(app: ApplicationDefinition) {
	assertDefinition(app);

	if (app.auth === undefined) {
		throw new TypeError('This application has no auth, so it has no accounts.');
	}

	const accounts = definedAccounts(app, app.auth);

	return Object.freeze({
		accounts: accounts.auth.accounts,
		accountServices: accounts.auth.token,
	});
}

export type { BootstrappedApp };
export { accountsOf, bootApplication, buildApplication, defineApplication, findApplicationRoot };
