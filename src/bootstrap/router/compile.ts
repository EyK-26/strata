/**
 * Turns a declared route set into the route sources the compiler merges. Security is composed by
 * the kernel alone: every route here is a `kernel.route` or `kernel.bindModel` call; this module
 * adds what runs inside the handler.
 */

import { createHash } from 'node:crypto';

import { currentCredentialSource } from '#core/auth/authContext';
import {
	type CheckedRecordPolicy,
	isCheckedRecordPolicy,
	isCheckedRoutePolicy,
	PolicyDeniedError,
	type RoutePolicy,
} from '#core/auth/policy';
import { CacheRepository } from '#core/cache/repository';
import {
	CORE_JSON_RESPONSE_POLICY_TOKEN,
	CORE_POLICY_GATE_TOKEN,
	CORE_POLICY_REGISTRY_TOKEN,
} from '#core/contracts/serviceTokens';
import { pluralize } from '#core/database/inflection';
import { type AnyModelClass, modelFieldKind, modelTable } from '#core/database/model';
import { ForbiddenError } from '#core/errors/http';
import {
	conditionalJsonResponse,
	snapshotJsonResponsePolicy,
} from '#core/http/conditionalResponse';
import { uniqueFieldError } from '#core/http/databaseError';
import { declaredFields, recordFormFailure } from '#core/http/formState';
import { currentRequestMeta } from '#core/http/requestMetaContext';
import type { RouteModelAuthorization } from '#core/http/securedRouteModelBinding';
import { buildRequestCacheKey, parsePositiveIntParam } from '#core/http/validation';
import { CORE_VIEW_RENDERER_TOKEN } from '#core/view/tokens';

import { bootRefusal } from '../bootRefusal';
import type { AppDependencies } from '../contracts';
import type { HttpKernel, HttpRouteOptions } from '../httpKernel';
import { HTTP_PERSISTENCE_OPTIONS } from '../httpPersistence';
import { applicationUrl, createModuleServices } from '../moduleServices';
import type { BusinessRequestPorts, HttpPersistenceOptions } from '../persistenceContracts';
import type { RouteSource } from '../routeCompiler';
import { recordRouteDescription } from '../routeContract';

import { type ContextServices, RouteContext } from './context';
import { describeRoute, operationContract, routeSummary } from './contract';
import { type ParentBinding, readDefinition, type RoutePlanEntry } from './define';
import { registerRoute } from './registry';
import { document, outputShape, respond, type ResponsePlan } from './respond';
import type { ControllerClass, RouteOptions, RouteSet } from './types';
import { joinRoutePath, parsePathTemplate } from './urls';
import { RedirectResult, ViewResult } from './values';

interface CompileOptions {
	readonly kernel: HttpKernel;
	readonly dependencies: AppDependencies;
	readonly surface: 'api' | 'web';
	/** Put in front of every compiled path; empty when the composer prefixes the sources. */
	readonly prefix: string;
	/** The prefix `url()` answers with. */
	readonly mount: string;
	/** The module that declares the routes; its name is in front of their names. */
	readonly module: string;
	/** The routes are only described, so no controller is constructed. */
	readonly inspecting?: boolean;
}

type Action = (context: RouteContext) => unknown;

type Endpoint = (
	request: Request,
	ports: BusinessRequestPorts,
	record?: unknown,
	parent?: unknown,
) => Promise<Response>;

/** One controller instance per application. */
const controllers = new WeakMap<object, Map<ControllerClass, object>>();

/** Built while routes are mounted, outside any request, so a failing constructor fails boot. */
function controllerInstance({ dependencies }: CompileOptions, Controller: ControllerClass): object {
	const built = controllers.get(dependencies.container) ?? new Map<ControllerClass, object>();

	controllers.set(dependencies.container, built);
	let instance = built.get(Controller);

	if (!instance) {
		try {
			instance = new Controller(createModuleServices(dependencies));
		} catch (error) {
			throw new TypeError(
				`${Controller.name || 'The controller'} could not be constructed: ${error instanceof Error ? error.message : String(error)}`,
				{ cause: error },
			);
		}

		built.set(Controller, instance);
	}

	return instance;
}

function missingMethod(Controller: ControllerClass, method: string): TypeError {
	return new TypeError(
		`${Controller.name || 'The controller'} has no method "${method}". Write it as a method of the class, not a field.`,
	);
}

function controllerAction(
	compile: CompileOptions,
	Controller: ControllerClass,
	method: string,
): Action {
	// A method of the class, so that describing the routes need not construct it.
	if (typeof Reflect.get(Controller.prototype, method) !== 'function') {
		throw missingMethod(Controller, method);
	}

	// An inspected route never answers, so its controller is not constructed.
	const instance: object = compile.inspecting
		? Controller.prototype
		: controllerInstance(compile, Controller);

	const action: unknown = Reflect.get(instance, method);

	if (typeof action !== 'function') {
		throw missingMethod(Controller, method);
	}

	return (context) => Reflect.apply(action, instance, [context]);
}

/**
 * Everything a stored response depends on besides the data: the URL, the visitor and what their
 * credential may do, the workspace, and the shape the data is sent in.
 */
function cacheKey(
	plan: ResponsePlan,
	shape: string,
	request: Request,
	ports: BusinessRequestPorts,
): string {
	const { user } = ports.established.auth;

	const identity = JSON.stringify([
		buildRequestCacheKey('', request),
		shape,
		currentCredentialSource(),
		user && [
			user.role,
			// The role held, and the one in force: an owner without a second factor acts as a member.
			ports.established.workspaceMembershipRole,
			ports.established.memberships[0]?.role,
			user.authVersion,
			user.tokenId,
			[...(user.abilities ?? [])].sort(),
		],
	]);

	return `strata:route:${plan.name}:${createHash('sha256').update(identity).digest('hex')}`;
}

function cookieOptions({ container }: AppDependencies) {
	const { cookies } = container.resolve<HttpPersistenceOptions>(HTTP_PERSISTENCE_OPTIONS);

	if (!cookies) {
		throw new TypeError('Explicit cookie configuration is required to use cookies.');
	}

	return cookies;
}

/** The application's JSON response policy: ETags are sent unless it turned them off. */
function responsePolicy({ container }: AppDependencies) {
	return snapshotJsonResponsePolicy(
		container.has(CORE_JSON_RESPONSE_POLICY_TOKEN)
			? container.resolve(CORE_JSON_RESPONSE_POLICY_TOKEN)
			: { etagEnabled: true },
	);
}

/**
 * A cached read: the framework's own entries, under a prefix the application's cache refuses
 * to write, sent with an ETag unless the application turned ETags off.
 */
function routeCache(dependencies: AppDependencies) {
	const { cache } = dependencies;

	const entries = cache instanceof CacheRepository ? cache.frameworkEntries() : cache;

	const policy = responsePolicy(dependencies);

	return async (
		key: string,
		load: () => Promise<unknown>,
		tags: string[],
		request: Request,
	): Promise<Response> => {
		const data = tags.length
			? await entries.tags(...tags).remember(key, load)
			: await entries.remember(key, load);

		return conditionalJsonResponse(request, data, policy);
	};
}

/** `?_method=` names the route of a form post; the query class sees the rest of the query. */
function withoutFormVerb(request: Request): Request {
	if (!currentRequestMeta().formMethod) {
		return request;
	}

	const url = new URL(request.url);

	url.searchParams.delete('_method');
	const params: unknown = Reflect.get(request, 'params');

	return Object.assign(
		new Request(url.href, { method: request.method, headers: request.headers }),
		{
			params,
		},
	);
}

/**
 * The handler of one route, run after admission, authorization and record binding: validate,
 * call, serialize, all inside the request's database scope.
 */
function endpoint(
	compile: CompileOptions,
	plan: ResponsePlan,
	options: Pick<RouteOptions, 'input' | 'query' | 'cache'>,
	action: Action,
	written: AnyModelClass | undefined,
): Endpoint {
	const { dependencies } = compile;

	const { input: Input, query: Query, cache } = options;

	const table = written ? modelTable(written).name : undefined;

	const views = () => dependencies.container.resolve(CORE_VIEW_RENDERER_TOKEN);

	let url: ContextServices['url'] | undefined;

	const services: ContextServices = Object.freeze({
		get url() {
			url ??= applicationUrl(dependencies.container);

			return url;
		},
		gate: () => dependencies.container.resolve(CORE_POLICY_GATE_TOKEN),
		cookies: () => cookieOptions(dependencies),
		policyProblem: (resource: string, action: string) =>
			policyProblem(dependencies, resource, action),
	});

	const cachedJson = cache && routeCache(dependencies);

	const shape = cache ? JSON.stringify(outputShape(plan)) : '';

	const handle: Endpoint = async (request, ports, record, parent) => {
		try {
			const input = Input ? await new Input().validate(request) : undefined;

			const query = Query ? await new Query().validate(withoutFormVerb(request)) : undefined;

			const context = new RouteContext(request, ports, services, {
				input,
				query,
				record,
				parent,
				cached: cache ? plan.name : undefined,
			});

			if (!cachedJson) {
				return context.withCookies(await respond(plan, await action(context), request, views));
			}

			const tags =
				typeof cache.tags === 'function' ? cache.tags(context.params) : (cache.tags ?? []);

			return await cachedJson(
				cacheKey(plan, shape, request, ports),
				async () => {
					const value = await action(context);

					if (
						value === undefined ||
						value instanceof Response ||
						value instanceof ViewResult ||
						value instanceof RedirectResult
					) {
						throw new TypeError(`Route "${plan.name}" is cached: return the data to send.`);
					}

					return document(plan, value);
				},
				[...tags],
				request,
			);
		} catch (error) {
			// A unique violation no rule caught is a refusal of the field it belongs to.
			throw (Input && uniqueFieldError(error, declaredFields(Input), table)) ?? error;
		}
	};

	if (plan.surface !== 'web') {
		return handle;
	}

	return async (request, ports, record, parent) => {
		try {
			return forEnhancedForm(request, await handle(request, ports, record, parent));
		} catch (error) {
			recordFormFailure(error, request, Input);
			throw error;
		}
	};
}

/**
 * A `<Form>` with JavaScript follows a redirect itself: `XMLHttpRequest` would follow it unseen
 * and fetch the page only to throw it away.
 */
function forEnhancedForm(request: Request, response: Response): Response {
	const location = response.headers.get('location');

	if (
		request.headers.get('strata-form') !== '1' ||
		location === null ||
		response.status < 300 ||
		response.status > 399
	) {
		return response;
	}

	const headers = new Headers(response.headers);

	headers.delete('location');
	headers.set('strata-location', location);

	return new Response(null, { status: 204, headers });
}

const RECORD_ACTIONS = ['view', 'update', 'delete'] as const;

/** `recordPolicy()` pairs a check with a model; the binding verifies the mark at runtime. */
function isRecordPolicy(policy: object): policy is CheckedRecordPolicy<object> {
	return isCheckedRecordPolicy(policy);
}

function recordAuthorization(options: RouteOptions): RouteModelAuthorization<object> {
	const { policy, conceal, etag, requireIfMatch } = options;

	const settings = { conceal, etag, requireIfMatch };

	if (policy === false) {
		return { open: true, action: 'view', ...settings };
	}

	if (policy && isRecordPolicy(policy)) {
		return { ...policy, ...settings };
	}

	const action = RECORD_ACTIONS.find((known) => known === policy?.action);

	if (!policy || !action) {
		throw new TypeError('A bound model checks view, update, delete or a recordPolicy() action.');
	}

	return { resource: policy.resource, action, ...settings };
}

/** The policy of a route that binds no record; the kernel refuses a record action. */
function isRoutePolicy(
	policy: Exclude<NonNullable<RouteOptions['policy']>, false>,
): policy is RoutePolicy {
	return !isCheckedRecordPolicy(policy) || isCheckedRoutePolicy(policy);
}

/** Find a record of `model` by a declared scalar column, in the request's database scope. */
function recordLookup(model: AnyModelClass, key?: string) {
	const column: string = key ?? modelTable(model).primaryKey;

	const kind = modelFieldKind(model, column);

	if (!kind) {
		throw new TypeError(`Record key "${column}" must be a declared string or number field.`);
	}

	const lookup = (value: number | string, _request: Request, { database }: BusinessRequestPorts) =>
		database
			.model(model)
			.query()
			.whereDynamic({ [column]: value })
			.first();

	return { kind, lookup };
}

/** The record the parent parameter of a nested route names, as the request's database sees it. */
function parentFinder(parent: ParentBinding) {
	const found = recordLookup(parent.model);

	return async (request: Request, ports: BusinessRequestPorts) => {
		const params: unknown = Reflect.get(request, 'params');

		const raw = String(Reflect.get(Object(params), parent.param) ?? '');

		let key: number | string = raw;

		if (found.kind === 'number') {
			try {
				key = parsePositiveIntParam(raw, parent.param);
			} catch {
				return null;
			}
		}

		return found.lookup(key, request, ports);
	};
}

/**
 * A member route: the kernel finds the record and checks the policy before `run`. Under a parent,
 * the visitor must be allowed to view the parent and the record must belong to it; either failing
 * is a 404.
 */
function memberRoute(
	{ kernel, dependencies }: CompileOptions,
	{ path, options, parent, resource }: RoutePlanEntry,
	model: AnyModelClass,
	run: Endpoint,
	kernelOptions: HttpRouteOptions,
) {
	// A route outside a resource binds its only parameter.
	const parameter = resource ? 'id' : ([...parsePathTemplate(path).keys][0] ?? '');

	const record = recordLookup(model, options.key);

	const authorization = recordAuthorization(options);

	const parents = new WeakMap<Request, object>();

	const findParent = parent && parentFinder(parent);

	const column: string = options.key ?? modelTable(model).primaryKey;

	const lookup = async (
		value: number | string,
		request: Request,
		ports: BusinessRequestPorts,
	): Promise<object | null> => {
		if (!parent || !findParent) {
			return record.lookup(value, request, ports);
		}

		const owner = await findParent(request, ports);

		if (!owner) {
			return null;
		}

		try {
			await dependencies.container
				.resolve(CORE_POLICY_GATE_TOKEN)
				.authorizeRecord(parent.policy, 'view', ports.established.auth.user, owner, {
					database: ports.database,
				});
		} catch (error) {
			if (error instanceof PolicyDeniedError || error instanceof ForbiddenError) {
				return null;
			}

			throw error;
		}

		parents.set(request, owner);

		return ports.database
			.model(model)
			.query()
			.whereDynamic({
				[column]: value,
				[parent.column]: owner.get(modelTable(parent.model).primaryKey),
			})
			.first();
	};

	const bound = (request: Request, found: object, ports: BusinessRequestPorts) =>
		run(request, ports, found, parents.get(request));

	return record.kind === 'number'
		? kernel.bindModel(parameter, lookup, authorization, bound, kernelOptions)
		: kernel.bindModelByKey(parameter, lookup, authorization, bound, kernelOptions);
}

/** A collection route of a nested resource binds the parent with its `view` policy. */
function parentRoute(
	{ kernel }: CompileOptions,
	parent: ParentBinding,
	run: Endpoint,
	kernelOptions: HttpRouteOptions,
) {
	const find = parentFinder(parent);

	// By key whatever its type, so that a malformed one is not found, as on a member route.
	return kernel.bindModelByKey(
		parent.param,
		(_key, request, ports) => find(request, ports),
		// The parent is not what a write here creates, so conditional headers are not about it.
		{ resource: parent.policy, action: 'view', etag: false, precondition: false },
		(request: Request, found: object, ports: BusinessRequestPorts) =>
			run(request, ports, undefined, found),
		kernelOptions,
	);
}

/** How errors name the module that declares a route set. */
function describeSource(module: string): string {
	return module === 'application' ? 'the application' : `module "${module}"`;
}

/**
 * `web` names are bare and API names start with `api.`. A module is named in front of them,
 * except before a key that already names it (`api.tickets.show` in module `ticket`). A name
 * declared twice refuses the boot.
 */
function routeName({ module, surface }: RouteSetOptions, key: string): string {
	const [first] = key.split('.');

	const camel = module.replace(/-(\w)/g, (_, letter: string) => letter.toUpperCase());

	const named =
		module === 'application' ||
		[module, camel].some((spelled) => first === spelled || first === pluralize(spelled));

	return `${named ? '' : `${module}.`}${surface === 'api' ? 'api.' : ''}${key}`;
}

/** Only the framework's own composition can say what is registered. */
function policyProblem(
	{ container }: AppDependencies,
	resource: string,
	action: string,
): string | undefined {
	return container.has(CORE_POLICY_REGISTRY_TOKEN)
		? container.resolve(CORE_POLICY_REGISTRY_TOKEN).problem(resource, action)
		: undefined;
}

/** A check no policy can decide denies everyone: a misspelled name fails here instead. */
function assertPolicies(dependencies: AppDependencies, { options, parent }: RoutePlanEntry) {
	const checks = [
		...(options.policy ? [[options.policy.resource, options.policy.action] as const] : []),
		...(parent ? [[parent.policy, 'view'] as const] : []),
	];

	for (const [resource, action] of checks) {
		const problem = policyProblem(dependencies, resource, action);

		if (problem) {
			throw new TypeError(problem);
		}
	}
}

function source(compile: CompileOptions, name: string, path: string, value: unknown): RouteSource {
	return {
		name: `${describeSource(compile.module)} (${name})`,
		routes: { [path]: value },
		middleware: ['global', compile.surface],
	};
}

function compileRoute(compile: CompileOptions, entry: RoutePlanEntry, name: string): RouteSource {
	const { kernel, surface } = compile;

	const { methods, options, handler, parent } = entry;

	const {
		input,
		query,
		output,
		pagination,
		cache,
		status,
		summary,
		openApi,
		model,
		key,
		conceal,
		etag,
		requireIfMatch,
		policy,
		...access
	} = options;

	if (surface === 'web' && (output || cache)) {
		throw new TypeError('output and cache apply to API routes; a web route renders a view.');
	}

	const [Controller, method] = Array.isArray(handler) ? handler : [];

	const action: Action = Controller
		? controllerAction(compile, Controller, method)
		: (context) => Reflect.apply(Object(handler), undefined, [context]);

	const paginated = surface === 'api' && (pagination ?? false);

	const rowEtag =
		surface === 'api' &&
		etag === true &&
		!methods.includes('GET') &&
		responsePolicy(compile.dependencies).etagEnabled;

	const plan: ResponsePlan = Object.freeze({
		name,
		surface,
		output,
		inheritsOutput: entry.resource?.inheritsOutput,
		pagination: paginated,
		status: status ?? 200,
		noStore: entry.resource !== undefined,
		rowEtag,
	});

	const run = endpoint(compile, plan, options, action, options.model ?? entry.resource?.model);

	const tokenAbility =
		access.tokenAbility ?? (surface === 'api' ? entry.resource?.tokenAbility : undefined);

	const kernelOptions: HttpRouteOptions = {
		...access,
		...(tokenAbility === undefined ? {} : { tokenAbility }),
		surface,
		openApi: operationContract(
			{ ...options, pagination: paginated },
			routeSummary(entry.name),
			rowEtag,
		),
		...(policy && !model && isRoutePolicy(policy) ? { policy } : {}),
	};

	const route = model
		? memberRoute(compile, entry, model, run, kernelOptions)
		: parent
			? parentRoute(compile, parent, run, kernelOptions)
			: kernel.route((request, ports) => run(request, ports), kernelOptions);

	const described = recordRouteDescription(
		route,
		describeRoute(options, {
			name,
			action: Controller ? `${Controller.name}.${method}` : 'function',
			source: entry.source,
			...(compile.module === 'application' ? {} : { module: compile.module }),
		}),
	);

	return source(
		compile,
		name,
		joinRoutePath(compile.prefix, entry.path),
		Object.fromEntries(methods.map((verb) => [verb, described])),
	);
}

type RouteSetOptions = Pick<
	CompileOptions,
	'dependencies' | 'surface' | 'prefix' | 'mount' | 'module'
>;

/** The entries a surface serves: web forms have no API route. */
function servedEntries(routes: RouteSet, surface: CompileOptions['surface']) {
	return readDefinition(routes).filter(
		(entry) => !(surface === 'api' && entry.kind === 'route' && entry.resource?.form === false),
	);
}

/**
 * Register every name of a route set. Done for all of them before any is compiled, so that a
 * controller can ask for any URL while it is constructed.
 */
function registerRouteSet(routes: RouteSet, compile: RouteSetOptions): void {
	const { dependencies, surface, module, mount } = compile;

	for (const entry of servedEntries(routes, surface)) {
		registerRoute(dependencies.container, routeName(compile, entry.name), {
			path: joinRoutePath(mount, entry.path),
			methods: entry.kind === 'route' ? entry.methods : [],
			signed: entry.kind === 'route' && Boolean(entry.options.signed),
			routes,
			source: `${surface === 'api' ? 'API' : 'web'} routes of ${describeSource(module)}`,
		});
	}
}

/** A listed page is filled from the route's own parameters, so it names no other. */
function assertSignedPaths(signed: boolean | readonly string[] | undefined, route: string): void {
	const own = new Set(route.split('/'));

	for (const path of Array.isArray(signed) ? signed : []) {
		const unknown = path.split('/').find((part: string) => part.startsWith(':') && !own.has(part));

		if (unknown) {
			throw new TypeError(
				`the signed path "${path}" names ${unknown}, which ${route} does not have.`,
			);
		}
	}
}

/** One source per route, so a collision names both declarations. */
function compileRouteSet(routes: RouteSet, compile: CompileOptions): RouteSource[] {
	return servedEntries(routes, compile.surface).map((entry) => {
		const name = routeName(compile, entry.name);

		try {
			if (/^\/_strata(?:\/|$)/i.test(joinRoutePath(compile.prefix, entry.path))) {
				throw new TypeError('Paths under /_strata/ belong to the framework.');
			}

			if (entry.kind === 'asset') {
				return source(compile, name, joinRoutePath(compile.prefix, entry.path), entry.value);
			}

			if (compile.surface === 'api' && entry.resource?.form) {
				throw new TypeError('API resources have no create or edit action.');
			}

			assertPolicies(compile.dependencies, entry);
			assertSignedPaths(entry.options.signed, joinRoutePath(compile.mount, entry.path));

			return compileRoute(compile, entry, name);
		} catch (error) {
			throw bootRefusal(
				`Route "${name}": ${error instanceof Error ? error.message : String(error)}`,
				{ cause: error },
			);
		}
	});
}

export { compileRouteSet, registerRouteSet };
