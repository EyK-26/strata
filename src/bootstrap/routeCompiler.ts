import type {
	OpenApiOperation,
	OpenApiRouteMap,
	RegisteredRoute,
} from '@getstrata/core/openapi/registeredRoute';

import { readHttpRoutePolicy } from './httpRoutePolicy';

const ROUTE_METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'] as const;

const EXECUTABLE_METHODS = new Set<string>(ROUTE_METHODS);

const OPENAPI_METHODS = new Set<string>([...ROUTE_METHODS, 'TRACE']);

/** Ownership marker for a path claimed by a callable, file or directory route; never a method. */
const EXCLUSIVE_OWNER = '#exclusive';

// The symbol identifies a property on an owned route map. It holds no process-level state.
// Symbol.for preserves identity across independently bundled bootstrap entrypoints.
const inventoryKey = Symbol.for('@getstrata/owned-route-inventory');

interface RouteMapIndex {
	inventory: readonly RegisteredRoute[];
	methodsByPath: Readonly<Record<string, readonly string[] | undefined>>;
	inventoryByPath: Readonly<Record<string, readonly RegisteredRoute[] | undefined>>;
}

function readRouteMapIndex(routes: object): RouteMapIndex | undefined {
	return Object.getOwnPropertyDescriptor(routes, inventoryKey)?.value;
}

function readCompiledRoutePlan(routes: Record<string, unknown>): CompiledRoutePlan | undefined {
	const index = readRouteMapIndex(routes);

	return index && Object.freeze({ routes, inventory: index.inventory });
}

interface RouteSource {
	name: string;
	routes: Record<string, unknown>;
	metadata?: OpenApiRouteMap;
	middleware?: string[];
}

interface CompiledRoutePlan {
	routes: Record<string, unknown>;
	inventory: readonly RegisteredRoute[];
}

/**
 * Copy diagnostics, rejecting executable/cyclic metadata before it reaches a registry.
 * The copy keeps the input's JSON shape, which the public overload states; the implementation
 * builds it structurally and so works on `unknown`.
 */
function immutableCopy<T>(value: T): T;
function immutableCopy(value: unknown, ancestors?: Set<object>): unknown;
function immutableCopy(value: unknown, ancestors = new Set<object>()): unknown {
	if (value === null || typeof value !== 'object') {
		if (
			typeof value === 'function' ||
			typeof value === 'symbol' ||
			typeof value === 'bigint' ||
			(typeof value === 'number' && !Number.isFinite(value))
		) {
			throw new Error('Route metadata must contain only JSON values');
		}

		return value;
	}

	if (ancestors.has(value)) {
		throw new Error('Route metadata must not contain cycles');
	}

	if (
		!Array.isArray(value) &&
		Object.getPrototypeOf(value) !== Object.prototype &&
		Object.getPrototypeOf(value) !== null
	) {
		throw new Error('Route metadata must contain only JSON objects');
	}

	ancestors.add(value);
	const copy = Array.isArray(value)
		? value.map((entry) => immutableCopy(entry, ancestors))
		: Object.fromEntries(
				Object.entries(value).map(([key, entry]) => [key, immutableCopy(entry, ancestors)]),
			);

	ancestors.delete(value);

	return Object.freeze(copy);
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
		throw new Error(`Invalid route path: ${path}${source ? ` (${source})` : ''}`);
	}

	return result;
}

/** A wildcard path (`/prefix/*`) is a fallback: a bare handler there answers every method. */
function isFallbackPath(path: string): boolean {
	return path.endsWith('/*');
}

function routeMethods(
	handler: unknown,
	declaration: string,
	path: string,
): { methods: string[]; handler: unknown } {
	if (handler === false) {
		return { methods: [], handler };
	}

	if (handler instanceof Response) {
		return {
			methods: [...ROUTE_METHODS],
			handler: Object.freeze(Object.fromEntries(ROUTE_METHODS.map((method) => [method, handler]))),
		};
	}

	// A bare handler serves GET (and its implicit HEAD). Every other method, TRACE and
	// extension methods included, gets 405; declare a method map to accept writes. Only a
	// wildcard fallback, such as a catch-all 404, answers every method.
	if (typeof handler === 'function') {
		return { methods: isFallbackPath(path) ? ['*'] : ['GET'], handler };
	}

	if (handler && typeof handler === 'object' && !Array.isArray(handler)) {
		const entries = Object.entries(handler);

		// Method maps normalize to executable uppercase keys; native values keep their transport semantics.
		if (
			entries.some(
				([method, value]) =>
					OPENAPI_METHODS.has(method.toUpperCase()) ||
					typeof value === 'function' ||
					value instanceof Response,
			)
		) {
			const methods: Record<string, unknown> = {};

			for (const [rawMethod, value] of entries) {
				const method = rawMethod.toUpperCase();

				if (!EXECUTABLE_METHODS.has(method)) {
					throw new Error(`Unsupported route method: ${rawMethod} ${declaration}`);
				}

				if (Object.hasOwn(methods, method)) {
					throw new Error(`Duplicate route method: ${method} ${declaration}`);
				}

				if (typeof value !== 'function' && !(value instanceof Response)) {
					throw new Error(`Invalid route handler: ${method} ${declaration}`);
				}

				methods[method] = value;
			}

			return { methods: Object.keys(methods), handler: Object.freeze(methods) };
		}

		if (Object.prototype.toString.call(handler) === '[object HTMLBundle]') {
			return { methods: ['GET', 'HEAD'], handler };
		}

		if (handler instanceof Blob && 'exists' in handler && typeof handler.exists === 'function') {
			return { methods: ['*'], handler };
		}

		if (
			Object.getPrototypeOf(handler) === Object.prototype &&
			'dir' in handler &&
			typeof handler.dir === 'string' &&
			handler.dir.length > 0 &&
			entries.every(
				([key, value]) => key === 'dir' || (key === 'statCache' && typeof value === 'boolean'),
			)
		) {
			return { methods: ['*'], handler: Object.freeze({ ...handler }) };
		}

		throw new Error(`Invalid route method map or native route declaration: ${declaration}`);
	}

	throw new Error(`Invalid route handler: ${declaration}`);
}

function operationHandler(handler: unknown, method: string): unknown {
	return handler && typeof handler === 'object'
		? Object.getOwnPropertyDescriptor(handler, method)?.value
		: handler;
}

function operationPolicy(handler: unknown, middleware: readonly string[]) {
	return {
		middleware: readHttpRoutePolicy(handler) ?? middleware,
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

	const routes: Record<string, unknown> = Object.create(null);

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
				throw new Error(`OpenAPI metadata has no API route: ${source.name} ${path}`);
			}
		}

		for (const [rawPath, rawHandler] of Object.entries(source.routes)) {
			const compiledMethods = index?.methodsByPath[rawPath];

			const path =
				compiledMethods && !prefix ? rawPath : normalizeRoutePath(rawPath, prefix, source.name);

			const { methods, handler } = compiledMethods
				? { methods: compiledMethods, handler: rawHandler }
				: routeMethods(rawHandler, `${path} (${source.name})`, path);

			if (
				!compiledMethods &&
				handler &&
				typeof handler === 'object' &&
				'dir' in handler &&
				!path.endsWith('/*')
			) {
				throw new Error(`Directory route must end in /*: ${path} (${source.name})`);
			}

			if (methods.includes('HEAD')) {
				explicitHeads.add(path);
			}

			const collisionPath = path.replace(/:[^/]+/g, ':parameter');

			const canonicalPath = canonicalPaths.get(collisionPath);

			if (canonicalPath && canonicalPath !== path) {
				throw new Error(`Ambiguous route parameter names: ${canonicalPath} and ${path}`);
			}

			canonicalPaths.set(collisionPath, path);
			const previous = owners.get(path) ?? new Map<string, string>();

			// Callable, file and directory routes own their path outright: they cannot be merged
			// with a method map, so they conflict with any other declaration for the path.
			const exclusive = methods.includes('*') || typeof handler === 'function';

			for (const method of methods) {
				if (
					previous.has(method) ||
					previous.has('*') ||
					previous.has(EXCLUSIVE_OWNER) ||
					(exclusive && previous.size)
				) {
					throw new Error(
						`Duplicate route: ${method} ${path} (${[...previous.values()][0]} and ${source.name})`,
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
					throw new Error(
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

					inventory.push({
						method,
						path,
						...operationPolicy(operationHandler(handler, method), middleware),
						...(openApi ? { openApi } : {}),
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

				const openApi =
					metadata?.HEAD ??
					inherited?.find((entry) => entry.method === 'HEAD')?.openApi ??
					implicitHeadContract(operations.get('GET'));

				const get = inheritedGet ?? operationPolicy(operationHandler(handler, 'GET'), middleware);

				implicitHeads.set(path, {
					method: 'HEAD',
					path,
					middleware: get.middleware.length ? get.middleware : middleware,
					...(get.responseStatus !== undefined ? { responseStatus: get.responseStatus } : {}),
					...(openApi ? { openApi } : {}),
				});
			}

			for (const method of methods) {
				previous.set(method, source.name);
			}

			if (exclusive) {
				previous.set(EXCLUSIVE_OWNER, source.name);
			}

			owners.set(path, previous);

			if (Object.hasOwn(routes, path)) {
				const existing = routes[path];

				// Only method maps reach a merge: callable, file and directory routes own their path,
				// so the duplicate check above has already rejected them.
				if (
					typeof existing !== 'object' ||
					existing === null ||
					typeof handler !== 'object' ||
					handler === null ||
					Object.prototype.toString.call(existing) === '[object HTMLBundle]' ||
					Object.prototype.toString.call(handler) === '[object HTMLBundle]'
				) {
					throw new Error(`Cannot merge native bundle route: ${path}`);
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
		inventoryByPath: Object.freeze(inventoryByPath),
	});

	return Object.freeze({ routes: attachRouteMapIndex(routes, index), inventory: snapshot });
}

function attachRouteMapIndex(
	routes: Record<string, unknown>,
	index: RouteMapIndex,
): Record<string, unknown> {
	Object.defineProperty(routes, inventoryKey, { value: index, enumerable: false });

	return Object.freeze(routes);
}

function attachRouteInventory(
	routes: Record<string, unknown>,
	compiledRoutes: Record<string, unknown>,
): Record<string, unknown> {
	if (routes === compiledRoutes) {
		return routes;
	}

	const index = readRouteMapIndex(compiledRoutes);

	if (!index) {
		throw new Error('Route map has not been compiled');
	}

	for (const [path, methods] of Object.entries(index.methodsByPath)) {
		const value = routes[path];

		if (
			value &&
			typeof value === 'object' &&
			methods?.some((method) => EXECUTABLE_METHODS.has(method))
		) {
			Object.freeze(value);
		}
	}

	return attachRouteMapIndex(routes, index);
}

function getRouteInventory(routes: Record<string, unknown>): readonly RegisteredRoute[] {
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
	getRouteInventory,
	immutableCopy,
	isFallbackPath,
	normalizeRoutePath,
	readCompiledRoutePlan,
};
