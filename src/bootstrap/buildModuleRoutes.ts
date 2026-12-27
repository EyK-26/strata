import { API_PREFIX } from '#core/http/apiPrefix';

import type { AppDependencies, AppModule, AppRouteMap } from './contracts';
import { createHttpKernel } from './httpKernel';
import { compileRoutePlan, composeRouteMaps } from './routeCompiler';
import { publishRoutePlan } from './routeMetadata';
import { compileRouteSet, registerRouteSet } from './router/compile';

/** `api` serves `routes` as JSON under the API prefix; `web` serves `webRoutes` as HTML. */
type RouteSurface = 'api' | 'web';

interface BuildModuleRoutesOptions {
	modules: readonly AppModule[];
	/** What to build; the API alone by default. */
	surfaces?: readonly RouteSurface[];
	/** Describe the routes only: no controller is constructed and no route can answer. */
	inspecting?: boolean;
}

/** The route sets of one surface, with where each is served. */
function routeSets(
	dependencies: AppDependencies,
	{ modules, inspecting }: BuildModuleRoutesOptions,
	surface: RouteSurface,
) {
	const mount = surface === 'web' ? '' : API_PREFIX;

	return modules.flatMap(({ name, routes, webRoutes }) => {
		const set = surface === 'web' ? webRoutes : routes;

		return set
			? [
					{
						routes: set,
						compile: { dependencies, surface, mount, module: name, inspecting },
					},
				]
			: [];
	});
}

/** Compile the routes of the modules through one kernel. */
function buildModuleRoutes(
	dependencies: AppDependencies,
	options: BuildModuleRoutesOptions,
): AppRouteMap {
	const surfaces = (options.surfaces ?? ['api']).map(
		(surface) => [surface, routeSets(dependencies, options, surface)] as const,
	);

	// Every name of both surfaces is known before the first controller is constructed.
	for (const [, sets] of surfaces) {
		for (const { routes, compile } of sets) {
			registerRouteSet(routes, compile);
		}
	}

	const kernel = createHttpKernel(dependencies);

	const maps = surfaces.map(([, sets]) => {
		const plan = compileRoutePlan(
			sets.flatMap(({ routes, compile }) => compileRouteSet(routes, { kernel, ...compile })),
		);

		return publishRoutePlan(plan);
	});

	const [only, ...others] = maps;

	return only && !others.length ? only : composeRouteMaps(...maps);
}

export { buildModuleRoutes };
