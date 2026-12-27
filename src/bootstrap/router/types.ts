/** The types of the route declarations: what a handler receives and what a route set can name. */
import type { AuthUser } from '#core/auth/authContext';
import type { RoutePolicy } from '#core/auth/policy';
import type { AnyModelClass } from '#core/database/modelAuthoring';
import type { FormRequestClass } from '#core/http/formRequest';
import type { Middleware } from '#core/http/middleware';
import type { PaginationQuery } from '#core/http/pagination';
import type { OpenApiSchema } from '#core/openapi/registeredRoute';
import type { TenantContext } from '#core/tenant/tenantContext';
import type { ViewResponseOptions } from '#core/view/viewRenderer';

import type { ModuleServices } from '../contracts';
import type { RouteThrottleName, WebGuestHome } from '../httpRoutePolicy';
import type { BusinessRequestPorts, VerifiedTenantResolver } from '../persistenceContracts';
import type { RouteRequestPolicy } from '../requestPolicy';
import type { HttpRouteContract } from '../routeContract';

import type { CONVENTIONS } from './define';
import type { RouteValue } from './urls';

/** A class whose `validate(request)` turns a request body or query into typed values. */
type QueryClass = (new () => { validate(request: Request): unknown }) & {
	readonly schema?: OpenApiSchema;
};

/** A resource that serializes one value and describes it, as `defineJsonResource` returns. */
type OutputResource = {
	// A method signature, so a resource of any source type is accepted.
	serialize(source: unknown): object;
}['serialize'] & { readonly schema: OpenApiSchema };

/** One value, or (written `[resource]`) a list of them. */
type RouteOutput = OutputResource | readonly [OutputResource];

export interface CacheOptions {
	/** Writes to a model with one of these cache tags drop the stored response. */
	readonly tags?:
		readonly string[] | ((params: Readonly<Record<string, string>>) => readonly string[]);
}

/** Access rules a route, a group or a resource can declare. */
interface AccessOptions {
	readonly auth?: 'guest' | 'account' | 'required' | 'verified';
	/** Required of every credential: session users need it from their role. */
	readonly ability?: string;
	/** Required of bearer and API tokens only. */
	readonly tokenAbility?: string;
	/** Admit opaque tokens for an account operation that needs identity alone. */
	readonly token?: 'identity';
	readonly admin?: boolean;
	readonly signed?: boolean | readonly string[];
	readonly passwordConfirm?: boolean;
	readonly throttle?: RouteThrottleName;
	readonly csrf?: 'exempt';
	readonly middleware?: readonly Middleware[];
	readonly request?: RouteRequestPolicy;
}

interface GroupOptions extends Omit<AccessOptions, 'csrf'> {
	/** A static path in front of every route of the group. */
	readonly prefix?: string;
}

interface RouteOptions extends AccessOptions {
	readonly home?: WebGuestHome;
	/**
	 * A policy check, for the record of the model the route binds if it binds one. `false` on a
	 * read that binds a model: whoever may reach the route may see any row.
	 */
	readonly policy?: false | RoutePolicy;
	readonly verifiedTenant?: VerifiedTenantResolver;
	/** The request class that validates the body of a write. */
	readonly input?: FormRequestClass;
	/** The class that validates the query of a read. */
	readonly query?: QueryClass;
	readonly output?: RouteOutput;
	/** The route returns a page of `output`. */
	readonly pagination?: boolean;
	/** Keep the serialized response of a GET per user, workspace and URL. */
	readonly cache?: CacheOptions;
	readonly status?: number;
	readonly summary?: string;
	readonly openApi?: HttpRouteContract;
	/** Bind the last path parameter to a record of this model; needs `policy`. */
	readonly model?: AnyModelClass;
	readonly key?: string;
	readonly conceal?: boolean;
	readonly etag?: boolean;
	readonly requireIfMatch?: boolean;
}

type ResourceAction = keyof typeof CONVENTIONS;

type ApiAction = Exclude<ResourceAction, 'create' | 'edit'>;

type ActionOptions = Pick<
	RouteOptions,
	| 'ability'
	| 'tokenAbility'
	| 'admin'
	| 'signed'
	| 'passwordConfirm'
	| 'throttle'
	| 'middleware'
	| 'request'
	| 'openApi'
	| 'status'
	| 'summary'
	| 'pagination'
	| 'cache'
	| 'conceal'
	| 'etag'
	| 'requireIfMatch'
>;

/**
 * The record a nested resource lives under: its class, and optionally the column that points at
 * it and the name of its policy.
 */
type ParentOption =
	| AnyModelClass
	| { readonly model: AnyModelClass; readonly column?: string; readonly policy?: string };

interface ResourceOptions {
	readonly model: AnyModelClass;
	/** Bind the path parameter to a record its policy lets the visitor view. */
	readonly parent?: ParentOption;
	/** More routes of the same records: `/:id/...` binds one, any other path none. */
	readonly routes?: Readonly<Record<string, RouteDeclaration>>;
	/** Updates and deletes need an `If-Match` header, and `show` sends the `ETag`. */
	readonly requireIfMatch?: boolean;
	readonly input?: { readonly store?: FormRequestClass; readonly update?: FormRequestClass };
	/** The query class of `index`. */
	readonly query?: QueryClass;
	readonly output?: OutputResource;
	readonly only?: readonly ResourceAction[];
	readonly actions?: { readonly [Action in ResourceAction]?: ActionOptions };
	/** The policy name; defaults to the last path segment. */
	readonly policy?: string;
	/** The name of the token abilities; defaults to the policy name. `false` refuses API tokens. */
	readonly abilities?: string | false;
	readonly key?: string;
	readonly auth?: 'account' | 'required' | 'verified';
}

/**
 * What no value is, so that the error spells the key. An object type: a literal would reduce
 * the whole options type to `never`, and the error would blame every other key.
 */
interface UnknownOption<Key> {
	readonly unknownOption: Key;
}

/**
 * Misspelled options are compile errors although the options type is inferred; the message
 * names the key.
 */
type Exact<Options, Shape> = {
	readonly [Key in Exclude<keyof Options, keyof Shape>]: UnknownOption<Key>;
};

/** The same, for the objects a resource nests. */
type ExactResource<Options> = Exact<Options, ResourceOptions> & {
	readonly [Key in 'input' & keyof Options]: Exact<
		Options[Key],
		NonNullable<ResourceOptions['input']>
	>;
} & {
	readonly [Key in 'actions' & keyof Options]: Exact<
		Options[Key],
		Record<ResourceAction, never>
	> & {
		readonly [Action in keyof Options[Key]]: Exact<Options[Key][Action], ActionOptions>;
	};
};

export interface ContextShape {
	readonly params?: object;
	readonly input?: unknown;
	readonly query?: unknown;
	readonly record?: unknown;
	readonly parent?: unknown;
}

type Field<Shape, Name, Fallback> = Name extends keyof Shape ? Shape[Name] : Fallback;

/** The validated values of a request class; any other type stands for itself. */
type Validated<Source> = Source extends abstract new () => {
	validate(request: Request): infer Values;
}
	? Awaited<Values>
	: Source;

/**
 * Where route sets are listed, so that `url()`, `route()` and `useForm` check the names. The key
 * is the prefix of the names: `web` (none), `api`, a module's name or `<module>.api`. A module
 * whose keys already start with its name, as generated ones do, is listed as `web:<module>` and
 * `api:<module>`, which add no module name.
 */
// biome-ignore lint/suspicious/noEmptyInterface: applications add to it by declaration merging.
interface RouteRegistry {}

type KeyPrefix<Key extends string> = Key extends 'web' | `web:${string}`
	? ''
	: Key extends `api:${string}`
		? 'api.'
		: `${Key}.`;

type RegisteredEntries<Registry> = {
	[Key in keyof Registry & string]: Registry[Key] extends Routes<infer Tree>
		? Entries<Tree, KeyPrefix<Key>, ''>
		: never;
}[keyof Registry & string];

type RegisteredPaths<Registry> = {
	[Entry in RegisteredEntries<Registry> as Entry['name']]: Entry['path'];
};

/** The URL of a named route. Names are plain strings until a routes file registers them. */
type UrlOf<Registry> = [keyof Registry] extends [never]
	? (name: string, params?: Readonly<Record<string, RouteValue>>) => string
	: <Name extends keyof RegisteredPaths<Registry> & string>(
			name: Name,
			// Conditional, so that an unknown name is reported as such and not as a missing argument.
			...args: Name extends keyof RegisteredPaths<Registry>
				? UrlArguments<RegisteredPaths<Registry>[Name] & string>
				: []
		) => string;

type UrlFor = UrlOf<RouteRegistry>;

interface AbsoluteUrlOptions {
	readonly query?: Readonly<Record<string, RouteValue>>;
}

/** An absolute link to a named route, which needs options when its path has parameters. */
type AbsoluteUrlOf<Registry> = [keyof Registry] extends [never]
	? (
			name: string,
			options?: AbsoluteUrlOptions & { readonly params?: Readonly<Record<string, RouteValue>> },
		) => Promise<string>
	: <Name extends keyof RegisteredPaths<Registry> & string>(
			name: Name,
			...args: Name extends keyof RegisteredPaths<Registry>
				? [ParamNames<RegisteredPaths<Registry>[Name] & string>] extends [never]
					? [options?: AbsoluteUrlOptions & { readonly params?: never }]
					: [options: AbsoluteUrlOptions & SignedParams<RegisteredPaths<Registry>[Name] & string>]
				: []
		) => Promise<string>;

type AbsoluteUrlFor = AbsoluteUrlOf<RouteRegistry>;

interface SignedUrlOptions {
	/** How long the link works, in seconds. */
	readonly expiresIn: number;
	/** Signed with the path: a changed value is refused. */
	readonly query?: Readonly<Record<string, RouteValue>>;
}

type SignedParams<Path extends string> = [ParamNames<Path>] extends [never]
	? { readonly params?: never }
	: { readonly params: Readonly<Record<ParamNames<Path>, RouteValue>> };

/** A signed link to a named route, named as for `url()`. */
type SignedUrlOf<Registry> = [keyof Registry] extends [never]
	? (
			name: string,
			options: SignedUrlOptions & { readonly params?: Readonly<Record<string, RouteValue>> },
		) => Promise<string>
	: <Name extends keyof RegisteredPaths<Registry> & string>(
			name: Name,
			options: SignedUrlOptions &
				(Name extends keyof RegisteredPaths<Registry>
					? SignedParams<RegisteredPaths<Registry>[Name] & string>
					: unknown),
		) => Promise<string>;

type SignedUrlFor = SignedUrlOf<RouteRegistry>;

type TargetOf<Paths> = {
	[Name in keyof Paths & string]: [ParamNames<Paths[Name] & string>] extends [never]
		? Name | readonly [name: Name]
		: readonly [name: Name, params: Readonly<Record<ParamNames<Paths[Name] & string>, RouteValue>>];
}[keyof Paths & string];

/**
 * A path, an absolute URL such as `signedUrl()` returns, a route name, or a name with its
 * parameters; names are checked once registered.
 */
type RouteTarget = [keyof RouteRegistry] extends [never]
	? string | readonly [name: string, params?: Readonly<Record<string, RouteValue>>]
	: `/${string}` | `http${'' | 's'}://${string}` | TargetOf<RegisteredPaths<RouteRegistry>>;

/** The members of a context that are the same on every route. */
interface RequestContext {
	readonly request: Request;
	/** The pagination query, parsed when read. */
	readonly page: PaginationQuery;
	readonly tenant: TenantContext;
	readonly database: BusinessRequestPorts['database'];
	readonly url: UrlFor;
	/** The signed-in user; reading it answers 401, or redirects to sign-in, for anyone else. */
	readonly user: AuthUser;
	/** The signed-in user, or `null` on a public page. */
	readonly visitor: AuthUser | null;
	/** The application's own cookies: signed, HttpOnly, set on the response returned. */
	readonly cookies: import('#core/http/cookieJar').Cookies;
	/** Refuse with 403 what the policy of `resource` does not allow the signed-in user. */
	readonly authorize: (resource: string, action: string, record?: unknown) => Promise<void>;
}

/**
 * What a handler receives. Name what the method uses (`Context<{ record: Project; input:
 * typeof UpdateProjectRequest }>`); the route that declares the method must provide it.
 */
interface Context<Shape extends ContextShape = object> extends RequestContext {
	readonly params: Field<Shape, 'params', Readonly<Record<string, string>>>;
	readonly input: Validated<Field<Shape, 'input', unknown>>;
	readonly query: Validated<Field<Shape, 'query', unknown>>;
	readonly record: Field<Shape, 'record', unknown>;
	readonly parent: Field<Shape, 'parent', unknown>;
}

/**
 * The context a route provides. It is not spelled as a `Context` instantiation, so TypeScript
 * compares it member by member with what a method asks for.
 */
type Provided<Params, Input, Query, Model, Parent> = RequestContext & {
	readonly params: Params;
	readonly input: Validated<Input>;
	readonly query: Validated<Query>;
	readonly record: Model;
	readonly parent: Parent;
};

type ParamName<Segment extends string> = Segment extends `:${infer Name}` ? Name : never;

type ParamNames<Path extends string> = Path extends `${infer First}/${infer Rest}`
	? ParamName<First> | ParamNames<Rest>
	: ParamName<Path>;

type PathParams<Path extends string> = Readonly<Record<ParamNames<Path>, string>>;

/** A path that starts with the record parameter of a resource. */
type MemberPath = '/:id' | `/:id/${string}`;

type ModelOf<Options> = Options extends { readonly model: infer Class extends AnyModelClass }
	? Class['prototype']
	: undefined;

type ParentOf<Options> = Options extends {
	readonly parent: infer Class extends AnyModelClass;
}
	? Class['prototype']
	: Options extends { readonly parent: { readonly model: infer Class extends AnyModelClass } }
		? Class['prototype']
		: undefined;

type RouteContext<Path extends string, Options> = Provided<
	PathParams<Path>,
	Field<Options, 'input', 'declare "input" on this route'>,
	Field<Options, 'query', undefined>,
	ModelOf<Options>,
	undefined
>;

/** A controller is built once per application from the application's services. */
type ControllerClass<Instance extends object = object> = new (services: ModuleServices) => Instance;

/**
 * A function, `[Controller, "method"]`, or (on an extra route of a resource) the name of a method.
 * Returns `void` so that TypeScript never has to infer what a controller returns.
 */
type Handler<Provided, Method extends string> =
	| Method
	| ((context: Provided) => void)
	| readonly [ControllerClass<Record<NoInfer<Method>, (context: Provided) => void>>, Method];

type CollectionAction = 'index' | 'create' | 'store';

type InputOf<Options, Action extends ResourceAction> = Action extends 'store' | 'update'
	? Field<Field<Options, 'input', object>, Action, `declare input.${Action} on this resource`>
	: undefined;

type ActionContext<Options, Path extends string, Action extends ResourceAction> = Provided<
	PathParams<Action extends CollectionAction ? Path : `${Path}/:id`>,
	InputOf<Options, Action>,
	Action extends 'index' ? Field<Options, 'query', undefined> : undefined,
	Action extends CollectionAction ? undefined : ModelOf<Options>,
	ParentOf<Options>
>;

type ActionMethods<Options, Path extends string, Actions extends ResourceAction> = {
	[Action in Actions]: (context: ActionContext<Options, Path, Action>) => void;
};

/** `only` selects the methods; without it the API actions are required and web forms are checked. */
type ConventionalController<Options, Path extends string> = Options extends {
	readonly only: readonly (infer Action extends ResourceAction)[];
}
	? ActionMethods<Options, Path, Action>
	: ActionMethods<Options, Path, ApiAction> &
			Partial<ActionMethods<Options, Path, 'create' | 'edit'>>;

/** The context of an extra route: the resource's record and parent, and the route's own input. */
type ExtraContext<Options, Path extends string, Route> =
	Route extends RouteDeclaration<infer Extra, string, infer Own>
		? Provided<
				PathParams<Extra extends MemberPath ? `${Path}/:id` : Path> & PathParams<Extra>,
				Field<Own, 'input', 'declare "input" on this route'>,
				Field<Own, 'query', undefined>,
				Extra extends MemberPath ? ModelOf<Options> : undefined,
				ParentOf<Options>
			>
		: never;

/** An extra route names a method of the resource's controller. */
type ExtraMethods<Options, Path extends string> = Options extends {
	readonly routes: infer Routes;
}
	? {
			[
				Key in keyof Routes as Routes[Key] extends RouteDeclaration<string, infer Method>
					? string extends Method
						? never
						: Method
					: never
			]: (context: ExtraContext<Options, Path, Routes[Key]>) => void;
		}
	: unknown;

type ResourceController<Options, Path extends string> = ConventionalController<Options, Path> &
	ExtraMethods<Options, Path>;

type ResourceActionNames<Instance, Options> = Options extends {
	readonly only: readonly (infer Action extends ResourceAction)[];
}
	? Action
	: ApiAction | Extract<keyof Instance, 'create' | 'edit'>;

type ExtraPaths<Options> = Options extends { readonly routes: infer Routes }
	? {
			[Key in keyof Routes]: Routes[Key] extends RouteDeclaration<infer Path> ? Path : never;
		}
	: object;

/**
 * The standard actions of a resource return its model, so the resource's `output` has to
 * serialize one. A route that declares its own `output` returns whatever that reads.
 */
type OutputFits<Options> = Options extends {
	readonly model: infer Class extends AnyModelClass;
}
	? {
			readonly output?: (source: Class['prototype']) => object;
		}
	: unknown;

interface RouteDeclaration<
	Path extends string = string,
	Method extends string = string,
	Options = unknown,
	Verbs extends string = string,
> {
	/** The HTTP verbs, for the form types; `methods` holds them at run time. */
	readonly verbs?: Verbs;
	readonly method?: Method;
	readonly declared?: Options;
	readonly kind: 'route';
	readonly methods: readonly string[];
	readonly path: Path;
	readonly handler: unknown;
	readonly options: RouteOptions;
	readonly source?: string;
}

interface ResourceDeclaration<
	Path extends string = string,
	Actions extends string = string,
	Extra = object,
	Declared = unknown,
> {
	/** The `input` and `routes` options, which form types are derived from. */
	readonly declared?: Declared;
	readonly extra?: Extra;
	readonly kind: 'resource';
	readonly path: Path;
	readonly controller: ControllerClass;
	readonly options: ResourceOptions;
	readonly source?: string;
	readonly actionNames?: readonly Actions[];
}

interface GroupDeclaration<Prefix extends string = string, Routes = RouteTree> {
	readonly kind: 'group';
	readonly prefix: Prefix;
	readonly options: AccessOptions;
	readonly routes: Routes;
}

interface AssetDeclaration<Path extends string = string> {
	readonly kind: 'asset';
	readonly path: Path;
	readonly value: unknown;
	readonly source?: string;
}

type Declaration =
	RouteDeclaration | ResourceDeclaration | GroupDeclaration<string, object> | AssetDeclaration;

interface RouteTree {
	readonly [name: string]: Declaration;
}

type ResourcePath<Path extends string, Action> = Action extends ResourceAction
	? `${Path}${(typeof CONVENTIONS)[Action]['path']}`
	: never;

type ResourceEntries<Name extends string, Path extends string, Actions> = Actions extends string
	? { name: `${Name}.${Actions}`; path: ResourcePath<Path, Actions> }
	: never;

type ExtraEntries<Name extends string, Path extends string, Extra> = {
	[Key in keyof Extra & string]: {
		name: `${Name}.${Key}`;
		path: `${Path}${Extra[Key] & string}`;
	};
}[keyof Extra & string];

type Entries<Tree, Name extends string, Prefix extends string> = {
	[Key in keyof Tree & string]: Tree[Key] extends
		RouteDeclaration<infer Path> | AssetDeclaration<infer Path>
		? { name: `${Name}${Key}`; path: `${Prefix}${Path}` }
		: Tree[Key] extends ResourceDeclaration<infer Path, infer Actions, infer Extra>
			? | ResourceEntries<`${Name}${Key}`, `${Prefix}${Path}`, Actions>
				| ExtraEntries<`${Name}${Key}`, `${Prefix}${Path}`, Extra>
			: Tree[Key] extends GroupDeclaration<infer Part, infer Routes>
				? Entries<Routes, `${Name}${Key}.`, `${Prefix}${Part}`>
				: never;
}[keyof Tree & string];

type UrlArguments<Path extends string> = [ParamNames<Path>] extends [never]
	? []
	: [params: Readonly<Record<ParamNames<Path>, RouteValue>>];

/** What `defineRoutes` returns; the framework mounts it on the API or the web surface. */
interface RouteSet {
	readonly kind: 'routes';
}

/** A route set that remembers its declarations, for the registry of route names. */
interface Routes<Tree> extends RouteSet {
	readonly tree?: Tree;
}

/** A page to render with the request at hand. */
interface ViewOptions extends Omit<ViewResponseOptions, 'request' | 'form'> {}

export type {
	AbsoluteUrlFor,
	AbsoluteUrlOf,
	ParamNames,
	AccessOptions,
	ActionOptions,
	AssetDeclaration,
	ExtraPaths,
	OutputFits,
	ParentOption,
	RouteRegistry,
	RouteTarget,
	SignedUrlFor,
	SignedUrlOf,
	UrlFor,
	UrlOf,
	Context,
	ControllerClass,
	Declaration,
	Exact,
	ExactResource,
	GroupDeclaration,
	GroupOptions,
	Handler,
	OutputResource,
	ResourceAction,
	ResourceActionNames,
	ResourceController,
	ResourceDeclaration,
	ResourceOptions,
	RouteContext,
	RouteDeclaration,
	RouteOptions,
	RouteOutput,
	Routes,
	RouteSet,
	RouteTree,
	ViewOptions,
};
