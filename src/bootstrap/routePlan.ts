import type { AppRouteDeclarations, AppRouteMap } from '@getstrata/core/contracts/di';
import type { OpenApiRouteMap, RegisteredRoute } from '@getstrata/core/openapi/registeredRoute';

import { compileRoutePlan, getRouteInventory, readCompiledRoutePlan } from './routeCompiler';

/** Validate and snapshot an owned route map, preserving any existing attached contracts. */
function compileRouteMap(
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

/** Compose already compiled or raw maps without losing per-operation metadata. */
function composeRouteMaps(...maps: AppRouteDeclarations[]): AppRouteMap {
	return compileRoutePlan(maps.map((routes, index) => ({ name: `routes ${index + 1}`, routes })))
		.routes;
}

export type { RegisteredRoute };
export { compileRouteMap, composeRouteMaps, getRouteInventory };

export type { RouteRequestPolicy } from './requestPolicy';
export { withRouteRequestPolicy } from './requestPolicy';
