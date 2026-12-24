export {
	ConfigStore,
	type ConfigStoreLike,
	createServiceToken,
	ServiceContainer,
	type ServiceContainerLike,
	type ServiceToken,
} from '@getstrata/core/contracts/container';
export type {
	AppContext,
	AppDependencies,
	AppNativeRouteValue,
	AppRouteCallback,
	AppRouteDeclarations,
	AppRouteEntry,
	AppRouteMap,
	AppRouteMethod,
	AppRouteMethodMap,
	AppRouteValue,
	CachedJson,
	MutableAppDependencies,
	ProviderContext,
	ServiceFactory,
	ServiceProvider,
} from '@getstrata/core/contracts/di';
export {
	assertAppDependenciesComplete,
	getRequiredDependency,
	resolveService,
} from '@getstrata/core/contracts/di';

import type {
	AppDependencies,
	AppRouteDeclarations,
	CachedJson,
	ServiceProvider,
} from '@getstrata/core/contracts/di';
import type { QueueDispatcher } from '@getstrata/core/queue';

import type { HttpKernel } from './httpKernel.ts';

/** Application capabilities supplied directly to module controllers. */
interface ModuleServices {
	readonly queue: QueueDispatcher;
	readonly outbox: Readonly<Pick<import('@getstrata/core/events/outbox').SqlOutbox, 'publish'>>;
	readonly views: import('@getstrata/core/view').ViewRenderer;
	/** A framework service, or one the application declares in `providers`. */
	resolve<T>(token: import('@getstrata/core/contracts/token').ServiceToken<T>): T;
}

interface ModuleRouteContext {
	readonly services: ModuleServices;
	/** Supplied to API route factories. Empty when the composer prefixes every route. */
	readonly apiPrefix?: string;
	dependencies: AppDependencies;
	cachedJson: CachedJson;
	kernel: HttpKernel;
}

import type { OpenApiRouteMap } from '@getstrata/core/openapi/registeredRoute';

/**
 * Abilities a module grants to workspace roles in an RLS application with workspace accounts.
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
 * in an application with workspace grants, whose requests carry workspace roles' grants instead;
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
				database: import('@getstrata/core/database/session').DatabaseSession,
			) => T | Promise<T>,
		): Promise<T>;
		/** Validate the command argument and select a workspace transaction before invoking work. */
		withWorkspace<T>(
			workspaceId: string | undefined,
			work: (
				database: import('@getstrata/core/database/session').TransactionSession,
			) => T | Promise<T>,
		): Promise<T>;
		readonly app: Pick<
			import('./application').CommandBootstrappedApp,
			'invoke' | 'queue' | 'outbox' | 'config'
		>;
		readonly services: ModuleServices;
		readonly args: Readonly<Record<string, string | undefined>>;
		readonly options: Readonly<Record<string, string | boolean | undefined>>;
	}): void | Promise<void>;
}

interface AppModule {
	/** Paths match this module's API route map before apiPrefix is applied. */
	openApi?: OpenApiRouteMap;
	name: string;
	order?: number;
	tableName?: string;
	cacheTags?: readonly string[];
	cacheDeleteExtraTags?: readonly string[];
	providers?: ServiceProvider[];
	policies?: Readonly<Record<string, import('@getstrata/core/auth/policy').Policy>>;
	/** Models this module owns, registered after the application's own `models`. */
	models?: NonNullable<import('@getstrata/core/database/bindings').DatabaseDefinition['models']>;
	/** Abilities this module grants, added to the application's role abilities. */
	abilities?: ModuleAbilities;
	/** Explicit declarations from this feature; no recursive discovery within a module. */
	jobs?: readonly import('./discoverJobs').JobManifestEntry[];
	listeners?: readonly import('./discoverListeners').ListenerDeclarations[];
	durableListeners?: readonly import('@getstrata/core/events/outbox').DurableListener[];
	commands?: Readonly<Record<string, ApplicationCommand>>;
	schedule?(
		schedule: import('./schedule').ApplicationSchedule,
		services: ModuleServices,
	): undefined;
	routes?(context: ModuleRouteContext): AppRouteDeclarations;
	webRoutes?(context: ModuleRouteContext): AppRouteDeclarations;
}

export type {
	OpenApiOperation,
	OpenApiRouteMap,
	OpenApiSchema,
} from '@getstrata/core/openapi/registeredRoute';
export type {
	ApplicationHttpExtensions,
	BeforeAuthenticationRequest,
	BusinessRequestPorts,
	BusinessRouteHandler,
	HttpPersistenceOptions,
	RecordPolicyContext,
} from './persistenceContracts';
export type {
	AppModule,
	ApplicationCommand,
	ModuleAbilities,
	ModuleRouteContext,
	ModuleServices,
	ModuleWorkspaceAbilities,
};
