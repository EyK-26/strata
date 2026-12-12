import type { RouteHandler } from '@getstrata/core/http/middleware';
import type { RouteRequest } from '@getstrata/core/http/route';


import type { AppDependencies } from '../contracts.ts';
import {
	type RouteModelBindingPorts,
	securedBindRouteModelByKey,
} from '../http/securedRouteModelBinding.ts';
import type { HttpKernel } from '../httpKernel.ts';
import { createHttpKernel } from '../httpKernel.ts';

/** Read Bun native `:param` values from a route handler request. */
export function routeParams(request: Request): Record<string, string> {
	const raw: unknown = 'params' in request ? request.params : undefined;

	if (!raw || typeof raw !== 'object') {
		return {};
	}

	// Bun owns decoding. Create own data properties so names such as __proto__
	// cannot invoke Object.prototype setters or disappear from the copied map.
	return Object.fromEntries(Object.entries(raw).map(([key, value]) => [key, String(value)]));
}

/**
 * Copy Bun's already decoded route params onto its native Request for RouteRequest handlers.
 * Mutates the request in place so instanceof Request and Bun internals stay valid.
 *
 * `TParams` is the handler's declaration of its route's parameter names, which the router
 * guarantees but cannot be checked here; the overload states it, the implementation works
 * with the decoded string map.
 */
export function toRouteRequest<TParams extends Record<string, string>>(
	request: Request,
): RouteRequest<TParams>;

export function toRouteRequest(request: Request): RouteRequest<Record<string, string>> {
	const params = routeParams(request);

	Object.defineProperty(request, 'params', {
		value: params,
		enumerable: true,
		configurable: true,
		writable: true,
	});

	// defineProperty does not refine the request's static type; the property now exists.
	return request as RouteRequest<Record<string, string>>;
}

/**
 * Secured route-model binding for string keys (slugs, UUIDs).
 * Public HTML show pages should look up the model in the controller instead.
 * If this wrapper is still used on HTML, a missing model becomes a styled 404
 * and GET ETags are skipped for HTML / composite objects unless `etag: true`.
 */
export function wrapSecuredRouteModelByKey<
	TParams extends Record<string, string>,
	TModel,
	TParam extends keyof TParams & string,
>(
	param: TParam,
	resolver: (key: string, request: RouteRequest<TParams>) => Promise<TModel>,
	authorization: {
		resource: string;
		action: 'view' | 'create' | 'update' | 'delete';
		etag?: boolean;
	},
	handler: (request: RouteRequest<TParams>, model: TModel) => Response | Promise<Response>,
	ports: RouteModelBindingPorts,
): RouteHandler {
	const bound = securedBindRouteModelByKey(param, resolver, authorization, handler, ports);

	return async (request) => bound(toRouteRequest<TParams>(request));
}

/** Convenience alias for `createHttpKernel`. */
export function createRouteKernel(dependencies: AppDependencies): HttpKernel {
	return createHttpKernel(dependencies);
}
