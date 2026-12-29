/**
 * Flattens a tree of declarations into one checked list of routes: names are key paths, a
 * resource is the routes of its actions, group access is merged into each route, and every
 * mistake fails here with the route's name.
 */

import { COLLECTION_POLICY_ACTIONS, RECORD_POLICY_ACTIONS } from '#core/auth/policy';
import type { AppNativeRouteValue } from '#core/contracts/di';
import { type AnyModelClass, isModelClass, modelFieldKind } from '#core/database/modelAuthoring';

import { bootRefusal } from '../bootRefusal';
import { isDirectoryRoute, isNativeRouteValue, isSignedOption } from '../routeValues';

import { isPlain } from './snapshot';
import type {
	AccessOptions,
	ActionOptions,
	Declaration,
	OutputResource,
	ParentOption,
	ResourceAction,
	ResourceDeclaration,
	RouteDeclaration,
	RouteOptions,
	Routes,
	RouteSet,
	RouteTree,
} from './types';
import { joinRoutePath, parsePathTemplate, type PathTemplate } from './urls';

/** The conventional actions, in the order they are declared and matched. */
const CONVENTIONS = {
	index: { methods: ['GET'], path: '', policy: 'viewAny', ability: 'list' },
	create: { methods: ['GET'], path: '/create', policy: 'create', ability: 'create' },
	store: { methods: ['POST'], path: '', policy: 'create', ability: 'create' },
	show: { methods: ['GET'], path: '/:id', policy: 'view', ability: 'view' },
	edit: { methods: ['GET'], path: '/:id/edit', policy: 'update', ability: 'update' },
	update: { methods: ['PUT', 'PATCH'], path: '/:id', policy: 'update', ability: 'update' },
	destroy: { methods: ['DELETE'], path: '/:id', policy: 'delete', ability: 'delete' },
} as const;

function isResourceAction(key: string): key is ResourceAction {
	return Object.hasOwn(CONVENTIONS, key);
}

const RESOURCE_ACTIONS = Object.keys(CONVENTIONS).filter(isResourceAction);

const ACCESS_KEYS = [
	'auth',
	'ability',
	'tokenAbility',
	'token',
	'admin',
	'signed',
	'passwordConfirm',
	'throttle',
	'csrf',
	'middleware',
	'request',
] as const satisfies readonly (keyof AccessOptions)[];

const GROUP_KEYS: readonly string[] = [...ACCESS_KEYS.filter((key) => key !== 'csrf'), 'prefix'];

/** What an extra route of a resource may declare: its model and policy are the resource's. */
const EXTRA_KEYS: readonly string[] = [
	...ACCESS_KEYS,
	'home',
	'verifiedWorkspace',
	'input',
	'query',
	'output',
	'pagination',
	'cache',
	'status',
	'summary',
	'openApi',
	'conceal',
	'etag',
	'requireIfMatch',
];

const ROUTE_KEYS: readonly string[] = [...EXTRA_KEYS, 'policy', 'model', 'key'];

const RESOURCE_KEYS: readonly string[] = [
	'model',
	'parent',
	'input',
	'query',
	'output',
	'only',
	'actions',
	'routes',
	'policy',
	'abilities',
	'key',
	'auth',
	'requireIfMatch',
];

/** A conventional action takes what an extra route does, less what the resource declares. */
const ACTION_KEYS = EXTRA_KEYS.filter(
	(key) =>
		!['auth', 'csrf', 'home', 'token', 'verifiedWorkspace', 'input', 'query', 'output'].includes(
			key,
		),
);

const METHODS: readonly string[] = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'];

/** The record a nested resource's routes live under. */
interface ParentBinding {
	readonly model: AnyModelClass;
	/** The path parameter that names it. */
	readonly param: string;
	/** The column of the resource's model that points at it. */
	readonly column: string;
	readonly policy: string;
}

interface RoutePlanEntry {
	readonly kind: 'route';
	readonly name: string;
	readonly methods: readonly string[];
	readonly path: string;
	readonly options: RouteOptions;
	readonly handler: unknown;
	readonly parent?: ParentBinding;
	/** Set on the routes a resource expands into; their record is always `:id`. */
	readonly resource?: {
		readonly model: AnyModelClass;
		/** Added on the API unless the route names its own token ability. */
		readonly tokenAbility?: string;
		/**
		 * Set on a web form action, true when the resource asked for it: the API refuses it then,
		 * and skips it otherwise.
		 */
		readonly form?: boolean;
		readonly inheritsOutput?: boolean;
	};
	readonly source?: string;
}

interface AssetPlanEntry {
	readonly kind: 'asset';
	readonly name: string;
	readonly path: string;
	readonly value: AppNativeRouteValue;
	readonly source?: string;
}

type PlanEntry = RoutePlanEntry | AssetPlanEntry;

const definitions = new WeakMap<object, readonly PlanEntry[]>();

function refuse(name: string, message: string): never {
	throw bootRefusal(`Route "${name}": ${message}`);
}

/** What is named has a value, at any depth: `undefined` would silently drop it. */
function assertDefined(name: string, key: string, value: unknown): void {
	if (value === undefined) {
		refuse(name, `${key} is declared as undefined.`);
	}

	if (Array.isArray(value) || isPlain(value)) {
		for (const [inner, nested] of Object.entries(value)) {
			assertDefined(name, inner, nested);
		}
	}
}

/** A plain object with only known keys: nothing is read from a prototype or a class instance. */
function assertOptions(name: string, options: unknown, allowed: readonly string[], kind: string) {
	if (!isPlain(options)) {
		refuse(name, `${kind} options are a plain object.`);
	}

	for (const key of Object.keys(options)) {
		if (!allowed.includes(key)) {
			refuse(name, `unknown ${kind} option "${key}".`);
		}

		assertDefined(name, key, Reflect.get(options, key));
	}
}

/** The defined access options of a declaration. */
function accessOf(options: object): AccessOptions {
	return Object.fromEntries(
		ACCESS_KEYS.flatMap((key) => {
			const value = Reflect.get(options, key);

			return value === undefined ? [] : [[key, value]];
		}),
	);
}

/** A child adds restrictions; it never relaxes or replaces what its groups require. */
function inherit(name: string, parent: AccessOptions, child: AccessOptions): AccessOptions {
	if (
		parent.auth !== undefined &&
		child.auth !== undefined &&
		parent.auth !== child.auth &&
		!(parent.auth === 'required' && child.auth === 'verified') &&
		!(parent.auth === 'account' && (child.auth === 'required' || child.auth === 'verified'))
	) {
		refuse(name, 'conflicting route group authentication.');
	}

	for (const key of ACCESS_KEYS) {
		if (
			key !== 'auth' &&
			key !== 'middleware' &&
			parent[key] !== undefined &&
			child[key] !== undefined &&
			JSON.stringify(parent[key]) !== JSON.stringify(child[key])
		) {
			refuse(name, `conflicting route group ${key}.`);
		}
	}

	const merged: AccessOptions = {
		...parent,
		...child,
		...(parent.middleware || child.middleware
			? { middleware: [...(parent.middleware ?? []), ...(child.middleware ?? [])] }
			: {}),
	};

	if (merged.auth === 'guest' && (merged.admin || merged.ability || merged.tokenAbility)) {
		refuse(name, 'guest routes cannot require administrator access or an ability.');
	}

	if (merged.auth === 'account' && merged.ability) {
		refuse(name, 'a route with auth "account" cannot require an ability of a member.');
	}

	return Object.freeze(merged);
}

function assertPath(name: string, path: unknown): asserts path is string {
	if (typeof path !== 'string' || !path.startsWith('/')) {
		refuse(name, 'a path starts with "/"; in a group, "/" is the group\'s own path.');
	}

	if (path.length > 1 && path.endsWith('/')) {
		refuse(name, `a path does not end with "/" (${path}).`);
	}
}

function template(name: string, path: string): PathTemplate {
	try {
		return parsePathTemplate(path);
	} catch (error) {
		return refuse(name, `${error instanceof Error ? error.message : 'Invalid path.'} (${path})`);
	}
}

function assertShapes(name: string, options: ActionOptions & Pick<RouteOptions, 'output'>): void {
	const { output, cache, status, pagination, ability, tokenAbility } = options;

	if (Array.isArray(output) && (output.length !== 1 || pagination)) {
		refuse(name, 'a list output is written [resource], without pagination.');
	}

	for (const resource of Array.isArray(output) ? output : output ? [output] : []) {
		if (typeof resource !== 'function' || !resource.schema) {
			refuse(name, 'output must be a JSON resource with a schema.');
		}
	}

	for (const value of [ability, tokenAbility]) {
		if (value !== undefined && (typeof value !== 'string' || !value.trim())) {
			refuse(name, 'an ability is a non-empty string.');
		}
	}

	for (const key of ['admin', 'passwordConfirm'] as const) {
		if (options[key] !== undefined && typeof options[key] !== 'boolean') {
			refuse(name, `${key} is a boolean.`);
		}
	}

	const { signed } = options;

	if (signed !== undefined && !isSignedOption(signed)) {
		refuse(name, 'signed is a boolean or a list of paths.');
	}

	if (pagination !== undefined && typeof pagination !== 'boolean') {
		refuse(name, 'pagination is a boolean.');
	}

	if (status !== undefined && !(Number.isInteger(status) && status >= 200 && status <= 299)) {
		refuse(name, 'status is a success status.');
	}

	if (cache !== undefined) {
		assertOptions(name, cache, ['tags'], 'cache');
	}
}

function checkRoute(name: string, methods: readonly string[], options: RouteOptions): void {
	assertShapes(name, options);

	const reads = methods.every((method) => method === 'GET');

	if (options.input && methods.includes('GET')) {
		refuse(name, 'input validates a request body; declare query on a read.');
	}

	if (options.cache && !reads) {
		refuse(name, 'only a GET response can be cached.');
	}

	if (options.cache && options.status !== undefined && options.status !== 200) {
		refuse(name, 'a cached response has status 200.');
	}

	const { policy } = options;

	if (policy) {
		const { action } = policy;

		if (options.model && COLLECTION_POLICY_ACTIONS.has(action)) {
			refuse(name, `the "${action}" policy action decides without a record; remove "model".`);
		}

		if (!options.model && RECORD_POLICY_ACTIONS.has(action)) {
			refuse(name, `the "${action}" policy action decides for one record; declare "model".`);
		}
	}

	if (options.model && policy === undefined) {
		refuse(name, 'a bound model needs a policy, such as { resource: "tasks", action: "view" }.');
	}

	// Leaving a record unchecked is said for a read alone.
	if (policy === false && !(options.model && reads)) {
		refuse(name, 'policy: false applies to a GET that binds a model.');
	}

	if (policy === false && options.conceal !== undefined) {
		refuse(name, 'conceal applies to a record a policy checks.');
	}

	for (const key of ['key', 'conceal', 'requireIfMatch'] as const) {
		if (options[key] !== undefined && !options.model) {
			refuse(name, `${key} applies to a bound model.`);
		}
	}

	// A write sends the tag of the record it returns, so it needs no model bound.
	if (options.etag !== undefined && !options.model && methods.includes('GET')) {
		refuse(name, 'etag applies to a bound model or to a route that writes.');
	}
}

function assertHandler(name: string, handler: unknown): void {
	if (
		typeof handler !== 'function' &&
		!(Array.isArray(handler) && typeof handler[0] === 'function' && typeof handler[1] === 'string')
	) {
		refuse(name, 'a handler is a function or [Controller, "method"].');
	}
}

function assertMethods(name: string, methods: readonly string[]): void {
	if (!methods.length || methods.some((method) => !METHODS.includes(method))) {
		refuse(name, 'methods are GET, POST, PUT, PATCH or DELETE.');
	}
}

/** A dot writes the name of a nested group out, as in `tickets.show`. */
function assertKey(name: string, key: string): void {
	if (!/^[A-Za-z_][\w-]*(\.[\w-]+)*$/.test(key)) {
		refuse(name, 'a route key is a word, or words joined by dots.');
	}
}

function planRoute(
	name: string,
	declaration: RouteDeclaration,
	prefix: string,
	group: AccessOptions,
): RoutePlanEntry {
	const { methods, options, handler, source } = declaration;

	assertOptions(name, options, ROUTE_KEYS, 'route');
	assertPath(name, declaration.path);
	assertMethods(name, methods);
	assertHandler(name, handler);

	const merged = Object.freeze({ ...options, ...inherit(name, group, accessOf(options)) });

	checkRoute(name, methods, merged);

	const path = joinRoutePath(prefix, declaration.path);

	const parameters = template(name, path).keys.size;

	if (merged.model && !parameters) {
		refuse(name, 'a bound model needs a path parameter.');
	}

	if (merged.model && parameters > 1) {
		refuse(
			name,
			'a route binds one record; nest the other as resource("/projects/:project/tasks", Controller, { model, parent }).',
		);
	}

	return Object.freeze({
		kind: 'route',
		name,
		methods,
		path,
		options: merged,
		handler,
		source,
	});
}

/** The parent of a nested resource, or none for a resource whose path is static. */
function planParent(
	name: string,
	path: string,
	model: AnyModelClass,
	parent: ParentOption | undefined,
): ParentBinding | undefined {
	const params = [...template(name, path).keys];

	const segments = path.split('/');

	if (segments.at(-1)?.startsWith(':') || path === '/') {
		refuse(name, 'a resource path ends with the name of the resource, such as "/tasks".');
	}

	if (parent === undefined) {
		if (params.length) {
			refuse(name, 'a path parameter in a resource path needs parent: the model it names.');
		}

		return undefined;
	}

	const [param] = params;

	if (params.length !== 1 || !param || param === 'id') {
		refuse(
			name,
			'a nested resource has one parent parameter other than ":id", such as "/projects/:project/tasks".',
		);
	}

	const declared = isModelClass(parent) ? { model: parent } : parent;

	assertOptions(name, declared, ['model', 'column', 'policy'], 'parent');

	const policy = declared.policy ?? segments[segments.indexOf(`:${param}`) - 1];

	if (!isModelClass(declared.model) || typeof policy !== 'string' || !policy.trim()) {
		refuse(name, 'parent is a model, with a policy name or a path segment before it that is one.');
	}

	const column = declared.column ?? `${param}_id`;

	if (!modelFieldKind(model, column)) {
		refuse(name, `the model has no "${column}" field; name it with parent: { model, column }.`);
	}

	return Object.freeze({ model: declared.model, param, column, policy });
}

/** A list of one resource's values. */
function listOf(resource: OutputResource): readonly [OutputResource] {
	return [resource];
}

/** One route of a resource, conventional or extra, before the resource's rules are applied. */
interface ResourceRoute {
	readonly label: string;
	readonly methods: readonly string[];
	/** The path below the resource's: one that starts with `/:id` binds the record. */
	readonly suffix: string;
	/** What the declaration says about this route. */
	readonly own: RouteOptions;
	/** What the convention gives it unless `own` says otherwise. */
	readonly defaults: RouteOptions;
	/** The controller method that answers it. */
	readonly method: string;
	/** The policy method that allows it, and the name of its token ability. */
	readonly policy: string;
	readonly ability: string;
	readonly form?: boolean;
	/** The route declares no `output` and was given the resource's. */
	readonly inherits?: boolean;
	readonly source?: string;
}

/** The records of a resource and the rules every one of its routes gets. */
function resourceBuilder(
	name: string,
	{ options, controller }: ResourceDeclaration,
	path: string,
	shared: AccessOptions,
) {
	const { model, key, routes = {}, requireIfMatch } = options;

	const parent = planParent(name, path, model, options.parent);

	const policy = options.policy ?? path.split('/').at(-1) ?? '';

	const abilities = options.abilities ?? policy;

	if (typeof policy !== 'string' || !policy.trim()) {
		refuse(name, 'policy is a name.');
	}

	if (abilities !== false && (typeof abilities !== 'string' || !abilities.trim())) {
		refuse(name, 'abilities is a name, or false to refuse API tokens.');
	}

	// A write that demands `If-Match` needs `show` to send the ETag.
	const sendsEtag = [
		options,
		...Object.values(options.actions ?? {}),
		...Object.values(routes).map((route) => route?.options),
	].some((declared) => declared?.requireIfMatch === true);

	// Where `show` sends the row's tag, so do `store` and `update`: a client writes again with it.
	const shown = options.actions?.show?.etag ?? sendsEtag;

	const build = (route: ResourceRoute): RoutePlanEntry => {
		const { label, methods, suffix, own, form } = route;

		const access = inherit(label, shared, accessOf(own));

		if (access.auth === 'guest' || access.csrf !== undefined) {
			refuse(label, 'resource routes cannot relax CSRF or sign-in.');
		}

		if (abilities === false && [own.ability, own.tokenAbility, own.token].some(Boolean)) {
			refuse(label, 'the route would let API tokens into a resource that refuses them.');
		}

		const member = suffix === '/:id' || suffix.startsWith('/:id/');

		const demanded = own.requireIfMatch ?? requireIfMatch;

		// The path of an extra route decides whether it has a record, and its key names the action.
		if ((member ? COLLECTION_POLICY_ACTIONS : RECORD_POLICY_ACTIONS).has(route.policy)) {
			refuse(
				label,
				`the "${route.policy}" policy action decides ${member ? 'without' : 'for one'} record, ` +
					`which a ${member ? 'member' : 'collection'} path ${member ? 'has' : 'lacks'}; choose another key or path.`,
			);
		}

		const merged: RouteOptions = Object.freeze({
			...route.defaults,
			...own,
			...access,
			auth: access.auth ?? 'required',
			policy: Object.freeze({ resource: policy, action: route.policy }),
			...(member ? { model, key } : {}),
			...(member && demanded !== undefined && methods.some((verb) => verb !== 'GET')
				? { requireIfMatch: demanded }
				: {}),
			...(member && route.method === 'show' && sendsEtag ? { etag: own.etag ?? true } : {}),
			...(shown && (route.method === 'store' || route.method === 'update')
				? { etag: own.etag ?? true }
				: {}),
		});

		checkRoute(label, methods, merged);

		const full = joinRoutePath(path, suffix);

		template(label, full);

		return Object.freeze({
			kind: 'route',
			name: label,
			methods,
			path: full,
			options: merged,
			handler: Object.freeze([controller, route.method]),
			parent,
			resource: Object.freeze({
				model,
				tokenAbility:
					abilities === false || own.tokenAbility !== undefined
						? undefined
						: `${abilities}:${route.ability}`,
				form,
				inheritsOutput: route.inherits,
			}),
			source: route.source,
		});
	};

	return build;
}

function planResource(
	name: string,
	declaration: ResourceDeclaration,
	prefix: string,
	group: AccessOptions,
): readonly RoutePlanEntry[] {
	const { options, controller, source } = declaration;

	assertOptions(name, options, RESOURCE_KEYS, 'resource');
	assertPath(name, declaration.path);

	if (typeof controller !== 'function') {
		refuse(name, 'a resource needs a controller class.');
	}

	const { model, only, input, output, routes = {} } = options;

	if (typeof model !== 'function') {
		refuse(name, 'a resource needs a model.');
	}

	const actions = options.actions ?? {};

	if (!isPlain(actions) || !isPlain(routes)) {
		refuse(name, 'actions and routes are plain objects.');
	}

	if (only !== undefined && (!Array.isArray(only) || !only.length)) {
		refuse(name, 'only lists at least one action.');
	}

	for (const action of [...(only ?? []), ...Object.keys(actions)]) {
		if (!isResourceAction(action)) {
			refuse(name, `unknown resource action "${action}".`);
		}

		if (only && !only.includes(action)) {
			refuse(name, `actions configures "${action}", which only leaves out.`);
		}
	}

	if (input !== undefined) {
		assertOptions(name, input, ['store', 'update'], 'input');
	}

	assertShapes(name, { output });

	const shared = inherit(name, group, accessOf(options));

	if (shared.auth === 'guest') {
		refuse(name, 'resources require signed-in visitors.');
	}

	if (group.tokenAbility !== undefined) {
		refuse(name, 'a resource action derives its token ability; a group cannot replace it.');
	}

	if ((group.ability !== undefined || group.token !== undefined) && options.abilities === false) {
		refuse(name, 'the group would let API tokens into a resource that refuses them.');
	}

	const build = resourceBuilder(name, declaration, joinRoutePath(prefix, declaration.path), shared);

	const selected = RESOURCE_ACTIONS.filter((action) =>
		only
			? only.includes(action)
			: (action !== 'create' && action !== 'edit') ||
				Object.hasOwn(actions, action) ||
				typeof controller.prototype[action] === 'function',
	);

	const conventional = selected.map((action) => {
		const convention = CONVENTIONS[action];

		const label = `${name}.${action}`;

		// A configured action is checked below whatever it holds; `undefined` is not a declaration.
		const own: ActionOptions = Object.hasOwn(actions, action)
			? Reflect.get(Object(actions), action)
			: {};

		assertOptions(label, own, ACTION_KEYS, 'action');

		if (own.cache && action !== 'index' && action !== 'show') {
			refuse(label, 'only index and show responses can be cached.');
		}

		const writes = action === 'store' || action === 'update';

		// What `index`, `show`, `store` and `update` return is serialized.
		const serialized = writes || action === 'index' || action === 'show';

		return build({
			label,
			methods: convention.methods,
			suffix: convention.path,
			own,
			defaults: {
				...(writes ? { input: input?.[action] } : {}),
				...(action === 'index' ? { query: options.query, pagination: true } : {}),
				...(output && serialized
					? { output: action === 'index' && own.pagination === false ? listOf(output) : output }
					: {}),
				status: action === 'store' ? 201 : action === 'destroy' ? 204 : 200,
			},
			method: action,
			policy: convention.policy,
			ability: convention.ability,
			...(action === 'create' || action === 'edit'
				? { form: Boolean(only?.includes(action)) || Object.hasOwn(actions, action) }
				: {}),
			source,
		});
	});

	const extra = Object.entries<RouteDeclaration>(routes).map(([key, route]) => {
		const label = `${name}.${key}`;

		assertKey(label, key);

		if (isResourceAction(key)) {
			refuse(label, 'is a resource action; give the route another key.');
		}

		if (route?.kind !== 'route') {
			refuse(label, 'an extra route of a resource is get, post, put, patch, del or match.');
		}

		const { methods, handler, options: own, path: suffix } = route;

		assertOptions(label, own, EXTRA_KEYS, 'resource route');
		assertPath(label, suffix);
		assertMethods(label, methods);

		if (typeof handler !== 'string') {
			refuse(label, 'an extra route names a method of the resource controller, such as "archive".');
		}

		const [first = '', ...rest] = suffix.slice(1).split('/');

		if ((first.startsWith(':') && first !== ':id') || rest.includes(':id')) {
			refuse(label, `the record of a resource is "/:id", at the start of the path (${suffix}).`);
		}

		// A member route returns the record, unless it says otherwise.
		const inherits = first === ':id' && !!output && !own.output && own.status !== 204;

		return build({
			label,
			methods,
			suffix,
			own,
			defaults: inherits ? { output } : {},
			inherits,
			method: handler,
			policy: key,
			ability: key,
			source: route.source,
		});
	});

	return [...conventional, ...extra];
}

function flatten(tree: RouteTree): readonly PlanEntry[] {
	const entries: PlanEntry[] = [];

	const active = new Set<object>();

	const collect = (routes: unknown, namespace: string, prefix: string, access: AccessOptions) => {
		if (!isPlain(routes)) {
			throw new TypeError(`Route "${namespace || 'routes'}": routes are a plain object.`);
		}

		if (active.has(routes)) {
			throw new TypeError(`Route "${namespace}": cyclic route group.`);
		}

		active.add(routes);

		for (const [key, declaration] of Object.entries<Declaration>({ ...routes })) {
			const name = namespace + key;

			assertKey(name, key);

			switch (declaration?.kind) {
				case 'route':
					entries.push(planRoute(name, declaration, prefix, access));
					break;
				case 'resource':
					entries.push(...planResource(name, declaration, prefix, access));
					break;
				case 'asset': {
					assertPath(name, declaration.path);

					if (Object.keys(access).length) {
						refuse(name, 'the transport serves an asset itself, without group access rules.');
					}

					// No rule of the application runs for it, so any other answer is a route.
					if (!isNativeRouteValue(declaration.value)) {
						refuse(name, 'an asset is a file, a directory or a bundle; answer with get() instead.');
					}

					const path = joinRoutePath(prefix, declaration.path);

					if (isDirectoryRoute(declaration.value) && !path.endsWith('/*')) {
						refuse(name, `Directory route must end in /*: ${path}`);
					}

					entries.push(
						Object.freeze({
							kind: 'asset',
							name,
							path,
							value: declaration.value,
							source: declaration.source,
						}),
					);
					break;
				}
				case 'group': {
					const part = declaration.prefix;

					if (part !== '' && !/^(\/[a-zA-Z0-9.~_-]+)+$/.test(part)) {
						refuse(name, 'a group prefix is a static path such as "/reports".');
					}

					assertOptions(name, declaration.options, GROUP_KEYS, 'group');
					collect(
						declaration.routes,
						`${name}.`,
						prefix + part,
						inherit(name, access, accessOf(declaration.options)),
					);
					break;
				}
				default:
					refuse(name, 'is not a route declaration.');
			}
		}

		active.delete(routes);
	};

	collect(tree, '', '', {});

	return Object.freeze(entries);
}

/** Declare the routes of one file. The file that receives them decides the surface. */
function defineRoutes<const Tree extends RouteTree>(tree: Tree): Routes<Tree> {
	const entries = flatten(tree);

	const shapes = new Set<string>();

	const names = new Set<string>();

	for (const entry of entries) {
		// A dotted key can spell the name a group or a resource makes.
		if (names.has(entry.name)) {
			refuse(entry.name, 'two declarations have this name.');
		}

		names.add(entry.name);

		template(
			entry.name,
			entry.kind === 'asset' ? entry.path.replace(/\/\*$/, '') || '/' : entry.path,
		);

		if (entry.kind === 'route') {
			for (const method of entry.methods) {
				const shape = `${method} ${entry.path.replace(/:\w+/g, ':')}`;

				if (shapes.has(shape)) {
					refuse(entry.name, `duplicate route ${method} ${entry.path}.`);
				}

				shapes.add(shape);
			}
		}
	}

	const routes: Routes<Tree> = Object.freeze({ kind: 'routes' as const });

	definitions.set(routes, entries);

	return routes;
}

/** The token abilities the `resource()` declarations of `routes` require. */
function resourceTokenAbilities(routes: RouteSet): readonly string[] {
	return readDefinition(routes).flatMap((entry) =>
		entry.kind === 'route' && entry.resource?.tokenAbility ? [entry.resource.tokenAbility] : [],
	);
}

function isRouteSet(value: unknown): value is RouteSet {
	return typeof value === 'object' && value !== null && definitions.has(value);
}

function readDefinition(routes: RouteSet): readonly PlanEntry[] {
	const entries = definitions.get(routes);

	if (!entries) {
		throw new TypeError('Routes must come from defineRoutes.');
	}

	return entries;
}

export type { ParentBinding, RoutePlanEntry };
export { CONVENTIONS, defineRoutes, isRouteSet, resourceTokenAbilities, readDefinition };
