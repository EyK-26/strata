export { createServiceToken, type ServiceResolver, type ServiceToken } from '#core/contracts/token';
export type {
	AppDependencies,
	AppNativeRouteValue,
	AppRouteCallback,
	AppRouteEntry,
	AppRouteMap,
	AppRouteMethod,
	AppRouteMethodMap,
	AppRouteValue,
	MutableAppDependencies,
} from '#core/contracts/di';
export { assertAppDependenciesComplete, getRequiredDependency } from '#core/contracts/di';

import type { QueueDispatcher } from '#core/queue/index';

/** Application capabilities supplied to controllers: a class takes this in its constructor. */
interface ModuleServices {
	readonly cache: import('#core/cache/tokens').CacheLike;
	readonly events: import('#core/events/index').EventDispatcher;
	readonly logger: import('#core/logging/logger').LogWriter;
	readonly mail: import('#core/mail/mailer').MailSender;
	/** Sends a notification to a user record, or to a recipient that routes itself. */
	readonly notifications: import('#core/notifications/types').Notifications;
	readonly storage: import('#core/storage/storage').Storage;
	readonly queue: QueueDispatcher;
	readonly outbox: Readonly<Pick<import('#core/events/outbox/index').SqlOutbox, 'publish'>>;
	/**
	 * An absolute link to a named route, for a mail: it starts with `APP_URL` and, with
	 * workspaces, leads to the host of the current one. A handler's own `url` gives the path.
	 */
	readonly url: import('./router/types').AbsoluteUrlFor;
	/**
	 * A link to a named `signed: true` route, accepted for `expiresIn` seconds, made as `url`
	 * makes one; with workspaces it is also bound to the current one.
	 */
	readonly signedUrl: import('./router/types').SignedUrlFor;
	/** The workspace's members, and new workspaces for the signed-in account, with tenancy "rls". */
	readonly workspaces: import('./workspaceService').WorkspaceService;
	/** Stripe customers and subscriptions, with `billing` in `defineApplication`. */
	readonly billing: import('./integrations/billingService').BillingService;
	/** A framework service, or one the application declares in `providers`. */
	resolve<T>(token: import('#core/contracts/token').ServiceToken<T>): T;
}

/**
 * Abilities a module grants to workspace roles, which an application with tenancy "rls" has.
 * A grant names the least role that receives it: `admin` abilities go to workspace
 * administrators and owners, `owner` abilities to owners only. Every workspace role already
 * receives the module's `member` abilities, so there is no `member` entry here.
 */
interface ModuleWorkspaceAbilities {
	readonly owner?: readonly string[];
	readonly admin?: readonly string[];
}

/**
 * Abilities a module grants. `member` abilities go to every signed-in member and to
 * administrators; `admin` abilities go to platform administrators only, and boot refuses them
 * in an RLS application, whose requests carry workspace roles' grants instead;
 * `workspace` abilities go to workspace roles, and boot refuses them in an application without
 * workspaces. Each ability belongs to one owner: the application or one module.
 */
interface ModuleAbilities {
	readonly admin?: readonly string[];
	readonly member?: readonly string[];
	readonly workspace?: ModuleWorkspaceAbilities;
}

/** An application command and its CLI argument contract. */
interface ApplicationCommand {
	/** One line, shown by `list` and `help`. */
	readonly description: string;
	readonly arguments?: readonly {
		readonly name: string;
		readonly description: string;
		readonly optional?: boolean;
	}[];
	/** Long option names without the dashes. */
	readonly options?: Readonly<
		Record<
			string,
			{
				readonly type: 'string' | 'boolean';
				readonly description: string;
				/** A command line without this option is refused. */
				readonly required?: boolean;
				/** A single letter for the one-dash form. */
				readonly short?: string;
				/** The value placeholder `help` shows, such as `<id>`. */
				readonly value?: string;
				/** The value of a string option the caller leaves out. */
				readonly default?: string;
			}
		>
	>;
	/** Command lines `help` shows. */
	readonly examples?: readonly string[];
	run(input: {
		/** Run against an application database without a tenant. */
		withDatabase<T>(
			work: (
				database: import('#core/database/session').DatabaseSession,
				/** As a seed's. Under row-level security, use the one of withWorkspace. */
				accounts: import('./auth/accountCreation').SeedAccounts,
			) => T | Promise<T>,
		): Promise<T>;
		/** Validate the command argument and select a workspace transaction before invoking work. */
		withWorkspace<T>(
			workspaceId: string | undefined,
			work: (
				database: import('#core/database/session').TransactionSession,
				/** As a seed's: accounts of this workspace. */
				accounts: import('./auth/accountCreation').SeedAccounts,
			) => T | Promise<T>,
		): Promise<T>;
		/**
		 * As `withWorkspace`, for every active workspace in turn, each in a transaction of its own.
		 * It stops at the first failure. Without row-level security it runs once, for workspace 1.
		 */
		forEachWorkspace(
			work: (
				database: import('#core/database/session').TransactionSession,
				accounts: import('./auth/accountCreation').SeedAccounts,
				workspaceId: number,
			) => unknown,
		): Promise<void>;
		readonly app: Pick<
			import('./application').CommandBootstrappedApp,
			'invoke' | 'operations' | 'queue' | 'outbox' | 'url' | 'config'
		>;
		readonly services: ModuleServices;
		readonly args: Readonly<Record<string, string | undefined>>;
		readonly options: Readonly<Record<string, string | boolean | undefined>>;
	}): void | Promise<void>;
}

/** What the default export of `src/db/seed.ts` receives. */
interface SeedContext {
	/** The environment `db:seed` was run with. */
	readonly environment: Readonly<Record<string, string | undefined>>;
	/** The seed's transaction; class queries use it too. */
	readonly database: import('#core/database/session').TransactionSession;
	readonly services: ModuleServices;
	/** Creates accounts the way sign-in expects them, once per email. */
	readonly accounts: import('./auth/accountCreation').SeedAccounts;
}

/** A command of the application or a module, as `strata <name>` runs it. */
interface NamedCommand extends ApplicationCommand {
	readonly name: string;
}

interface AppModule {
	name: string;
	order?: number;
	tableName?: string;
	cacheTags?: readonly string[];
	cacheDeleteExtraTags?: readonly string[];
	/** Services of this feature, declared like those of src/providers. */
	providers?: readonly import('#core/contracts/services').ServiceDeclaration[];
	policies?: readonly import('#core/auth/policy').PolicyClass[];
	/** Models this module owns, registered after the application's own `models`. */
	models?: NonNullable<import('#core/database/bindings').DatabaseDefinition['models']>;
	/** Abilities this module grants, added to the framework's role abilities. */
	abilities?: ModuleAbilities;
	/** Explicit declarations from this feature; no recursive discovery within a module. */
	jobs?: readonly import('./discovery').JobManifestEntry[];
	listeners?: readonly import('./discovery').Listener[];
	commands?: readonly NamedCommand[];
	schedule?: import('./discovery').ScheduleDefinition;
	/** What `defineRoutes` returns, served as JSON under the API prefix. */
	routes?: import('./router/types.ts').RouteSet;
	/** What `defineRoutes` returns, served as HTML. */
	webRoutes?: import('./router/types.ts').RouteSet;
}

export type {
	OpenApiOperation,
	OpenApiRouteMap,
	OpenApiSchema,
} from '#core/openapi/registeredRoute';
export type {
	ApplicationHttpExtensions,
	BeforeAuthenticationRequest,
	BusinessRequestPorts,
	BusinessRouteHandler,
	HttpPersistenceOptions,
	RecordPolicyContext,
} from './persistenceContracts';
export type { AppModule, ApplicationCommand, ModuleServices, NamedCommand, SeedContext };
