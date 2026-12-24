import type {
	AppRouteCallback,
	AppRouteDeclarations,
	AppRouteEntry,
	AppRouteMap,
	AppRouteMethod,
} from '@getstrata/core/contracts/di';
import type {
	OpenApiOperation,
	OpenApiRouteMap,
	RegisteredRoute,
} from '@getstrata/core/openapi/registeredRoute';

import { bootRefusal } from './bootRefusal';
import { readHttpRoutePolicy } from './httpRoutePolicy';
import { immutableCopy, readRouteContract } from './routeContract';
import {
	isBunFile,
	isDirectoryRoute,
	isHtmlBundle,
	isRouteCallback,
	isRouteMethod,
	isRouteMethodHandler,
	isRouteMethodMap,
	ROUTE_METHODS,
} from './routeValues';

const OPENAPI_METHODS = new Set<string>([...ROUTE_METHODS, 'TRACE']);

/** Ownership marker for a path claimed by a callable, file or directory route; never a method. */
const EXCLUSIVE_OWNER = '#exclusive';

// The symbol identifies a property on an owned route map. It holds no process-level state.
// Symbol.for preserves identity across independently bundled bootstrap entrypoints.
const inventoryKey = Symbol.for('@getstrata/owned-route-inventory');

interface RouteMapIndex {
	inventory: readonly RegisteredRoute[];
	methodsByPath: Readonly<Record<string, readonly string[] | undefined>>;
	/** Which source declared each method of a path, so a later collision still names it. */
	ownersByPath: Readonly<Record<string, ReadonlyMap<string, string> | undefined>>;
	inventoryByPath: Readonly<Record<string, readonly RegisteredRoute[] | undefined>>;
}

/**
 * An index as attached to one frozen map. `routes` is that map, typed: the compiler attaches an
 * index only to a map whose values it has classified, so reading it back needs no second pass.
 */
interface AttachedRouteMapIndex extends RouteMapIndex {
	routes: AppRouteMap;
}

function readRouteMapIndex(routes: object): AttachedRouteMapIndex | undefined {
	const index: AttachedRouteMapIndex | undefined = Object.getOwnPropertyDescriptor(
		routes,
		inventoryKey,
	)?.value;

	return index?.routes === routes ? index : undefined;
}

function readCompiledRoutePlan(routes: object): CompiledRoutePlan | undefined {
	const index = readRouteMapIndex(routes);

	return index && Object.freeze({ routes: index.routes, inventory: index.inventory });
}

interface RouteSource {
	name: string;
	/** Checked value by value: module route hooks are user code, typed or not. */
	routes: Readonly<Record<string, unknown>>;
	metadata?: OpenApiRouteMap;
	middleware?: string[];
}

interface CompiledRoutePlan {
	routes: AppRouteMap;
	inventory: readonly RegisteredRoute[];
}

interface ClassifiedRoute {
	methods: readonly string[];
	handler: AppRouteEntry;
}

function normalizeRoutePath(path: string, prefix = '', source?: string): string {
	const normalizedPrefix = prefix.replace(/\/+$/, '');

	const normalizedPath = path.startsWith('/') ? path : `/${path}`;

	const result = `${normalizedPrefix ? (normalizedPrefix.startsWith('/') ? normalizedPrefix : `/${normalizedPrefix}`) : ''}${normalizedPath}`;

	if (
		!path ||
		/[?#\s]/.test(result) ||
		result.includes('//') ||
		result.split('/').some((part) => part === '.' || part === '..')
	) {
		throw bootRefusal(`Invalid route path: ${path}${source ? ` (${source})` : ''}`);
	}

	return result;
}

/** A wildcard path (`/prefix/*`) is a fallback: a bare handler there answers every method. */
function isFallbackPath(path: string): boolean {
	return path.endsWith('/*');
}

/**
 * Validate one declared route value and return the methods it serves with its compiled entry. A
 * bare `Response` becomes a method map; a method map's keys become uppercase executable methods.
 */
function routeMethods(handler: unknown, declaration: string, path: string): ClassifiedRoute {
	if (handler === false) {
		return { methods: [], handler };
	}

	if (handler instanceof Response) {
		const methods: { [Method in AppRouteMethod]?: Response } = {};

		for (const method of ROUTE_METHODS) {
			methods[method] = handler;
		}

		return { methods: [...ROUTE_METHODS], handler: Object.freeze(methods) };
	}

	// A bare handler serves GET (and its implicit HEAD). Every other method, TRACE and
	// extension methods included, gets 405; declare a method map to accept writes. Only a
	// wildcard fallback, such as a catch-all 404, answers every method.
	if (isRouteCallback(handler)) {
		return { methods: isFallbackPath(path) ? ['*'] : ['GET'], handler };
	}

	if (handler && typeof handler === 'object' && !Array.isArray(handler)) {
		const entries = Object.entries(handler);

		// Method maps normalize to executable uppercase keys; native values keep their transport semantics.
		if (
			entries.some(
				([method, value]) =>
					OPENAPI_METHODS.has(method.toUpperCase()) || isRouteMethodHandler(value),
			)
		) {
			const methods: { [Method in AppRouteMethod]?: AppRouteCallback | Response } = {};

			for (const [rawMethod, value] of entries) {
				const method = rawMethod.toUpperCase();

				if (!isRouteMethod(method)) {
					throw bootRefusal(`Unsupported route method: ${rawMethod} ${declaration}`);
				}

				if (Object.hasOwn(methods, method)) {
					throw bootRefusal(`Duplicate route method: ${method} ${declaration}`);
				}

				if (!isRouteMethodHandler(value)) {
					throw bootRefusal(`Invalid route handler: ${method} ${declaration}`);
				}

				methods[method] = value;
			}

			return { methods: Object.keys(methods), handler: Object.freeze(methods) };
		}

		if (isHtmlBundle(handler)) {
			return { methods: ['GET', 'HEAD'], handler };
		}

		if (isBunFile(handler)) {
			return { methods: ['*'], handler };
		}

		if (isDirectoryRoute(handler)) {
			return { methods: ['*'], handler: Object.freeze({ ...handler }) };
		}

		throw bootRefusal(`Invalid route method map or native route declaration: ${declaration}`);
	}

	throw bootRefusal(`Invalid route handler: ${declaration}`);
}

function operationHandler(handler: unknown, method: string): unknown {
	return handler && typeof handler === 'object'
		? Object.getOwnPropertyDescriptor(handler, method)?.value
		: handler;
}

function operationPolicy(handler: unknown, middleware: readonly string[]) {
	return {
		middleware: readHttpRoutePolicy(handler) ?? middleware,
		...readRouteContract(handler),
		...(handler instanceof Response ? { responseStatus: handler.status } : {}),
	};
}

function implicitHeadContract(
	get: Readonly<OpenApiOperation> | undefined,
): OpenApiOperation | undefined {
	if (!get) {
		return undefined;
	}

	const { operationId: _operationId, requestBody: _requestBody, ...head } = get;

	if (head.responses) {
		head.responses = Object.fromEntries(
			Object.entries(head.responses).map(([status, { content: _content, ...response }]) => [
				status,
				response,
			]),
		);
	}

	return immutableCopy(head);
}

/** A single validation pass shared by module builders and final route composition. */
function compileRoutePlan(sources: readonly RouteSource[], prefix = ''): CompiledRoutePlan {
	const [onlySource] = sources;

	if (
		sources.length === 1 &&
		onlySource &&
		!prefix &&
		onlySource.metadata === undefined &&
		onlySource.middleware === undefined
	) {
		const compiled = readCompiledRoutePlan(onlySource.routes);

		if (compiled) {
			return compiled;
		}
	}

	const routes: Record<string, AppRouteEntry> = Object.create(null);

	const owners = new Map<string, Map<string, string>>();

	const inventory: RegisteredRoute[] = [];

	const canonicalPaths = new Map<string, string>();

	const implicitHeads = new Map<string, RegisteredRoute>();

	const explicitHeads = new Set<string>();

	const emptyInventory: readonly RegisteredRoute[] = [];

	for (const source of sources) {
		const index = readRouteMapIndex(source.routes);

		const middleware = Object.freeze(source.middleware ? immutableCopy(source.middleware) : []);

		for (const path of Object.keys(source.metadata ?? {})) {
			if (!Object.hasOwn(source.routes, path)) {
				throw bootRefusal(`OpenAPI metadata has no API route: ${source.name} ${path}`);
			}
		}

		for (const [rawPath, rawHandler] of Object.entries(source.routes)) {
			const compiledMethods = index?.methodsByPath[rawPath];

			// A compiled map's values were classified when it was compiled: read them back typed.
			const compiledHandler = index?.routes[rawPath];

			const path =
				compiledMethods && !prefix ? rawPath : normalizeRoutePath(rawPath, prefix, source.name);

			const declaration = `${path} (${source.name})`;

			const { methods, handler } =
				compiledMethods && compiledHandler !== undefined
					? { methods: compiledMethods, handler: compiledHandler }
					: routeMethods(rawHandler, declaration, path);

			if (!compiledMethods && isDirectoryRoute(handler) && !isFallbackPath(path)) {
				throw bootRefusal(`Directory route must end in /*: ${path} (${source.name})`);
			}

			if (methods.includes('HEAD')) {
				explicitHeads.add(path);
			}

			// Only a `:` that starts a segment is a parameter; Bun reads `/files:batchGet` literally.
			const collisionPath = path.replace(/(?<=\/):[^/]+/g, ':parameter');

			const canonicalPath = canonicalPaths.get(collisionPath);

			if (canonicalPath && canonicalPath !== path) {
				throw bootRefusal(`Ambiguous route parameter names: ${canonicalPath} and ${path}`);
			}

			canonicalPaths.set(collisionPath, path);
			const previous = owners.get(path) ?? new Map<string, string>();

			const declaredBy = index?.ownersByPath[rawPath];

			// Callable, file and directory routes own their path outright: they cannot be merged
			// with a method map, so they conflict with any other declaration for the path.
			const exclusive = methods.includes('*') || isRouteCallback(handler);

			for (const method of methods) {
				if (
					previous.has(method) ||
					previous.has('*') ||
					previous.has(EXCLUSIVE_OWNER) ||
					(exclusive && previous.size)
				) {
					const incoming = declaredBy?.get(method) ?? source.name;

					throw bootRefusal(
						`Duplicate route: ${method} ${path} (${previous.get(method) ?? [...previous.values()][0]} and ${incoming})`,
					);
				}
			}

			const metadata = immutableCopy(source.metadata?.[rawPath]);

			const operations = new Map(Object.entries(metadata ?? {}));

			for (const method of Object.keys(metadata ?? {})) {
				if (
					!OPENAPI_METHODS.has(method) ||
					(!methods.includes('*') &&
						!methods.includes(method) &&
						!(method === 'HEAD' && methods.includes('GET')))
				) {
					throw bootRefusal(
						`OpenAPI metadata has no API handler: ${method} ${path} (${source.name})`,
					);
				}
			}

			// Preserve contracts and explicit middleware; unclassified compositions inherit their boundary.
			const inherited = index ? (index.inventoryByPath[rawPath] ?? emptyInventory) : undefined;

			if (inherited) {
				inventory.push(
					...inherited
						.filter(
							(entry) =>
								entry.method !== 'HEAD' || !methods.includes('GET') || methods.includes('HEAD'),
						)
						.map((entry) => ({
							...entry,
							path,
							middleware: entry.middleware.length ? entry.middleware : middleware,
						})),
				);
			} else {
				for (const method of methods) {
					const openApi = operations.get(method);

					const policy = operationPolicy(operationHandler(handler, method), middleware);

					inventory.push({
						method,
						path,
						...policy,
						...(openApi ? { openApi: immutableCopy({ ...policy.openApi, ...openApi }) } : {}),
					});
				}

				if (methods.includes('*')) {
					for (const [method, openApi] of Object.entries(metadata ?? {})) {
						inventory.push({
							method,
							path,
							...operationPolicy(handler, middleware),
							...(openApi ? { openApi } : {}),
						});
					}
				}
			}

			if (methods.includes('GET') && !methods.includes('HEAD')) {
				const inheritedGet = inherited?.find((entry) => entry.method === 'GET');

				const get = inheritedGet ?? operationPolicy(operationHandler(handler, 'GET'), middleware);

				const inheritedHead = inherited?.find((entry) => entry.method === 'HEAD');

				const openApi =
					metadata?.HEAD ??
					inheritedHead?.openApi ??
					implicitHeadContract(operations.get('GET') ?? get.openApi);

				implicitHeads.set(path, {
					method: 'HEAD',
					path,
					implicitHead: !metadata?.HEAD && (inheritedHead?.implicitHead ?? true),
					...(get.credentials ? { credentials: get.credentials } : {}),
					...(get.model ? { model: get.model } : {}),
					...(get.declared ? { declared: get.declared } : {}),
					middleware: get.middleware.length ? get.middleware : middleware,
					...(get.responseStatus !== undefined ? { responseStatus: get.responseStatus } : {}),
					...(openApi ? { openApi } : {}),
				});
			}

			for (const method of methods) {
				previous.set(method, declaredBy?.get(method) ?? source.name);
			}

			if (exclusive) {
				previous.set(EXCLUSIVE_OWNER, declaredBy?.get(EXCLUSIVE_OWNER) ?? source.name);
			}

			owners.set(path, previous);

			if (Object.hasOwn(routes, path)) {
				const existing = routes[path];

				// Only method maps merge: callable, file and directory routes own their path, so the
				// duplicate check above has already rejected them; HTML bundles and `false` cannot.
				if (!isRouteMethodMap(existing) || !isRouteMethodMap(handler)) {
					throw bootRefusal(`Cannot merge native bundle route: ${path}`);
				}

				routes[path] = Object.freeze({ ...existing, ...handler });
			} else {
				routes[path] = handler;
			}
		}
	}

	for (const [path, head] of implicitHeads) {
		if (!explicitHeads.has(path)) {
			inventory.push(head);
		}
	}

	const inventoryByPath: Record<string, RegisteredRoute[]> = Object.create(null);

	for (const entry of inventory) {
		const entries = inventoryByPath[entry.path];

		if (entries) {
			entries.push(Object.freeze(entry));
		} else {
			inventoryByPath[entry.path] = [Object.freeze(entry)];
		}
	}

	for (const entries of Object.values(inventoryByPath)) {
		Object.freeze(entries);
	}

	const snapshot = Object.freeze(
		inventory.sort((left, right) => left.path.localeCompare(right.path)),
	);

	const methodsByPath: Record<string, readonly string[]> = Object.create(null);

	for (const [path, methods] of owners) {
		methodsByPath[path] = Object.freeze(
			[...methods.keys()].filter((key) => key !== EXCLUSIVE_OWNER),
		);
	}

	const index = Object.freeze({
		inventory: snapshot,
		methodsByPath: Object.freeze(methodsByPath),
		ownersByPath: Object.freeze(Object.fromEntries(owners)),
		inventoryByPath: Object.freeze(inventoryByPath),
	});

	return Object.freeze({ routes: attachRouteMapIndex(routes, index), inventory: snapshot });
}

function attachRouteMapIndex(routes: AppRouteMap, index: RouteMapIndex): AppRouteMap {
	const attached: AttachedRouteMapIndex = Object.freeze({
		inventory: index.inventory,
		methodsByPath: index.methodsByPath,
		ownersByPath: index.ownersByPath,
		inventoryByPath: index.inventoryByPath,
		routes,
	});

	Object.defineProperty(routes, inventoryKey, { value: attached, enumerable: false });

	return Object.freeze(routes);
}

function attachRouteInventory(routes: AppRouteMap, compiledRoutes: AppRouteMap): AppRouteMap {
	if (routes === compiledRoutes) {
		return routes;
	}

	const index = readRouteMapIndex(compiledRoutes);

	if (!index) {
		throw new Error('Route map has not been compiled');
	}

	for (const [path, methods] of Object.entries(index.methodsByPath)) {
		const value = routes[path];

		if (typeof value === 'object' && methods?.some(isRouteMethod)) {
			Object.freeze(value);
		}
	}

	return attachRouteMapIndex(routes, index);
}

function getRouteInventory(routes: object): readonly RegisteredRoute[] {
	const index = readRouteMapIndex(routes);

	if (!index) {
		throw new Error('Route map has not been compiled');
	}

	return index.inventory;
}

export type { CompiledRoutePlan, RouteSource };
export {
	attachRouteInventory,
	compileRoutePlan,
	routeMethods as classifyRouteValue,
	getRouteInventory,
	immutableCopy,
	isFallbackPath,
	readCompiledRoutePlan,
};

/** Validate and snapshot an owned route map, preserving any existing attached contracts. */
export function compileRouteMap(
	routes: AppRouteDeclarations,
	options: { middleware?: string[]; metadata?: OpenApiRouteMap } = {},
): AppRouteMap {
	if (
		(options.middleware !== undefined || options.metadata !== undefined) &&
		readCompiledRoutePlan(routes)
	) {
		throw new Error('Cannot replace contracts or middleware on an already compiled route map');
	}

	return compileRoutePlan([{ name: 'routes', routes, ...options }]).routes;
}

interface NamedRouteMap {
	readonly name: string;
	readonly routes: AppRouteDeclarations;
}

function isNamedRouteMap(map: AppRouteDeclarations | NamedRouteMap): map is NamedRouteMap {
	return typeof map.name === 'string';
}

/** Compose raw or compiled maps. Supply source names for diagnostics on conflicting routes. */
export function composeRouteMaps(...maps: (AppRouteDeclarations | NamedRouteMap)[]): AppRouteMap {
	return compileRoutePlan(
		maps.map((map, index) =>
			isNamedRouteMap(map) ? map : { name: `routes ${index + 1}`, routes: map },
		),
	).routes;
}
