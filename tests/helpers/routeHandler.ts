import type { AppRouteMap, AppRouteMethod } from '#core/contracts/di';

import { isFallbackPath } from '../../src/bootstrap/routeCompiler';
import { isRouteMethodMap } from '../../src/bootstrap/routeValues';

/** A route handler read back out of a route map. */
type RouteRequestHandler = (request: Request) => Promise<Response>;

/**
 * Route callbacks accept a request: a map's types cannot show a function's parameters, and the
 * route compiler checks only that each handler is a function, so the request contract is taken
 * on trust here as it is when the route is served.
 */
function isRequestCallback(
	value: unknown,
): value is (request: Request) => Response | Promise<Response> {
	return typeof value === 'function';
}

function declaredHandler(routes: AppRouteMap, path: string, method: AppRouteMethod): unknown {
	if (!Object.hasOwn(routes, path)) {
		return undefined;
	}

	const value = routes[path];

	if (isRouteMethodMap(value)) {
		return value[method];
	}

	// A bare handler serves GET and HEAD; on a wildcard (`/*`) path it serves every method.
	return method === 'GET' || method === 'HEAD' || isFallbackPath(path) ? value : undefined;
}

/**
 * The handler a route map serves for `method` at `path`, exactly as declared (no prefix is
 * added). Throws when the map has no handler for the method, or the path holds a native value
 * (an HTML bundle, a file or a directory) or `false`.
 */
function routeHandler(
	routes: AppRouteMap,
	path: string,
	method: AppRouteMethod = 'GET',
): RouteRequestHandler {
	const declared = declaredHandler(routes, path, method);

	if (isRequestCallback(declared)) {
		return async (request) => await declared(request);
	}

	throw new TypeError(`No ${method} handler for route ${path}`);
}

export type { RouteRequestHandler };
export { routeHandler };
