import type { AppRouteDeclarations, AppRouteMethod } from '@getstrata/core/contracts/di';

import { isFallbackPath } from '../../src/bootstrap/routeCompiler';
import { isRouteMethodMap } from '../../src/bootstrap/routeValues';

/** A route handler read back out of a route map, called with a request and optional extras. */
type RouteRequestHandler = (request: Request, ...rest: readonly unknown[]) => Promise<Response>;

/**
 * Route callbacks accept a request: a map's types cannot show a function's parameters, and the
 * route compiler checks only that each handler is a function, so the request contract is taken
 * on trust here as it is when the route is served.
 */
function isRequestCallback(
	value: unknown,
): value is (
	request: Request,
	...rest: readonly unknown[]
) => Response | undefined | Promise<Response | undefined> {
	return typeof value === 'function';
}

function staticReply(response: Response): RouteRequestHandler {
	return async () => {
		const copy = response.clone();

		return new Response(copy.body, copy);
	};
}

function declaredHandler(
	routes: AppRouteDeclarations,
	path: string,
	method: AppRouteMethod,
): unknown {
	if (!Object.hasOwn(routes, path)) {
		return undefined;
	}

	const value = routes[path];

	if (isRouteMethodMap(value)) {
		return value[method];
	}

	if (value instanceof Response) {
		return value;
	}

	// A bare handler serves GET and HEAD; on a wildcard (`/*`) path it serves every method.
	return method === 'GET' || method === 'HEAD' || isFallbackPath(path) ? value : undefined;
}

/**
 * The handler a route map serves for `method` at `path`, exactly as declared (no prefix is
 * added). A static `Response` serves a copy per call. Throws when the map has no handler for the
 * method, or the path holds a native value (an HTML bundle, a file or a directory) or `false`.
 */
function routeHandler(
	routes: AppRouteDeclarations,
	path: string,
	method: AppRouteMethod = 'GET',
): RouteRequestHandler {
	const declared = declaredHandler(routes, path, method);

	if (isRequestCallback(declared)) {
		return async (request, ...rest) => {
			const response = await declared(request, ...rest);

			if (!(response instanceof Response)) {
				throw new TypeError(`The ${method} handler for route ${path} returned no Response`);
			}

			return response;
		};
	}

	if (declared instanceof Response) {
		return staticReply(declared);
	}

	throw new TypeError(`No ${method} handler for route ${path}`);
}

export type { RouteRequestHandler };
export { routeHandler };
