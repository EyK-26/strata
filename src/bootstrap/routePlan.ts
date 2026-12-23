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

interface NamedRouteMap {
	readonly name: string;
	readonly routes: AppRouteDeclarations;
}

function isNamedRouteMap(map: AppRouteDeclarations | NamedRouteMap): map is NamedRouteMap {
	return typeof map.name === 'string';
}

/** Compose raw or compiled maps. Supply source names for diagnostics on conflicting routes. */
function composeRouteMaps(...maps: (AppRouteDeclarations | NamedRouteMap)[]): AppRouteMap {
	return compileRoutePlan(
		maps.map((map, index) =>
			isNamedRouteMap(map) ? map : { name: `routes ${index + 1}`, routes: map },
		),
	).routes;
}

export type { RegisteredRoute };
export { compileRouteMap, composeRouteMaps, getRouteInventory };

export type { RouteRequestPolicy } from './requestPolicy';
export { withRouteRequestPolicy } from './requestPolicy';
export { defineRoutes } from './namedRoutes';
