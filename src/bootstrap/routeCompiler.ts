import type {
	AppRouteCallback,
	AppRouteEntry,
	AppRouteMap,
	AppRouteMethod,
} from '#core/contracts/di';
import type {
	OpenApiOperation,
	OpenApiRouteMap,
	RegisteredRoute,
} from '#core/openapi/registeredRoute';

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

const NO_LABELS: readonly string[] = Object.freeze([]);

const OPENAPI_METHODS = new Set<string>([...ROUTE_METHODS, 'TRACE']);

/** Ownership marker for a path claimed by a callable, file or directory route; never a method. */
const EXCLUSIVE_OWNER = '#exclusive';

/** What each compiled map serves. Only the compiler writes it. */
const inventories = new WeakMap<object, readonly RegisteredRoute[]>();

/** The routes of one declarer, whose name a refused declaration reports. */
interface RouteSource {
	name: string;
	/** Checked value by value: module route hooks are user code, typed or not. */
	routes: Readonly<Record<string, unknown>>;
	metadata?: OpenApiRouteMap;
}

interface ClassifiedRoute {
	methods: readonly string[];
	handler: AppRouteEntry;
}

function normalizeRoutePath(path: string, source: string): string {
	const result = path.startsWith('/') ? path : `/${path}`;

	if (
		!path ||
		/[?#\s]/.test(result) ||
		result.includes('//') ||
		result.split('/').some((part) => part === '.' || part === '..')
	) {
		throw bootRefusal(`Invalid route path: ${path} (${source})`);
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

function operationPolicy(handler: unknown) {
	return {
		// A value the kernel did not compose, such as a served file, carries no labels.
		middleware: readHttpRoutePolicy(handler) ?? NO_LABELS,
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

/** Check every declared route of every source and build the one map the server serves. */
function compileRoutes(sources: readonly RouteSource[]): AppRouteMap {
	const routes: Record<string, AppRouteEntry> = Object.create(null);

	const owners = new Map<string, Map<string, string>>();

	const inventory: RegisteredRoute[] = [];

	const canonicalPaths = new Map<string, { path: string; source: string }>();

	const implicitHeads = new Map<string, RegisteredRoute>();

	const explicitHeads = new Set<string>();

	for (const source of sources) {
		for (const path of Object.keys(source.metadata ?? {})) {
			if (!Object.hasOwn(source.routes, path)) {
				throw bootRefusal(`OpenAPI metadata has no API route: ${source.name} ${path}`);
			}
		}

		for (const [rawPath, rawHandler] of Object.entries(source.routes)) {
			const path = normalizeRoutePath(rawPath, source.name);

			const declaration = `${path} (${source.name})`;

			const { methods, handler } = routeMethods(rawHandler, declaration, path);

			if (isDirectoryRoute(handler) && !isFallbackPath(path)) {
				throw bootRefusal(`Directory route must end in /*: ${path} (${source.name})`);
			}

			if (methods.includes('HEAD')) {
				explicitHeads.add(path);
			}

			// Only a `:` that starts a segment is a parameter; Bun reads `/files:batchGet` literally.
			const collisionPath = path.replace(/(?<=\/):[^/]+/g, ':parameter');

			const canonical = canonicalPaths.get(collisionPath);

			if (canonical && canonical.path !== path) {
				throw bootRefusal(
					`Ambiguous route parameter names: ${canonical.path} (${canonical.source}) and ${declaration}`,
				);
			}

			canonicalPaths.set(collisionPath, { path, source: source.name });
			const previous = owners.get(path) ?? new Map<string, string>();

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
					throw bootRefusal(
						`Duplicate route: ${method} ${path} (${previous.get(method) ?? [...previous.values()][0]} and ${source.name})`,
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

			for (const method of methods) {
				const openApi = operations.get(method);

				const policy = operationPolicy(operationHandler(handler, method));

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
						...operationPolicy(handler),
						...(openApi ? { openApi } : {}),
					});
				}
			}

			if (methods.includes('GET') && !methods.includes('HEAD')) {
				const get = operationPolicy(operationHandler(handler, 'GET'));

				const openApi =
					metadata?.HEAD ?? implicitHeadContract(operations.get('GET') ?? get.openApi);

				implicitHeads.set(path, {
					method: 'HEAD',
					path,
					implicitHead: !metadata?.HEAD,
					...(get.credentials ? { credentials: get.credentials } : {}),
					...(get.model ? { model: get.model } : {}),
					...(get.declared ? { declared: get.declared } : {}),
					middleware: get.middleware,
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

	const compiled: AppRouteMap = Object.freeze(routes);

	inventories.set(
		compiled,
		Object.freeze(
			inventory
				.map((entry) => Object.freeze(entry))
				.sort((left, right) => left.path.localeCompare(right.path)),
		),
	);

	return compiled;
}

function getRouteInventory(routes: object): readonly RegisteredRoute[] {
	const inventory = inventories.get(routes);

	if (!inventory) {
		throw new Error('Route map has not been compiled');
	}

	return inventory;
}

export type { RouteSource };
export { compileRoutes, getRouteInventory, immutableCopy, isFallbackPath };
