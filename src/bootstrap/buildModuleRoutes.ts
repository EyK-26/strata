import { API_PREFIX } from '#core/http/apiPrefix';

import type { AppDependencies, AppModule } from './contracts';
import type { HttpKernel } from './httpKernel';
import type { RouteSource } from './routeCompiler';
import { compileRouteSet, registerRouteSet } from './router/compile';

/** `api` serves `routes` as JSON under the API prefix; `web` serves `webRoutes` as HTML. */
type RouteSurface = 'api' | 'web';

interface BuildModuleRoutesOptions {
	kernel: HttpKernel;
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

/** The routes of the modules, composed by the kernel, ready to compile. */
function buildModuleRoutes(
	dependencies: AppDependencies,
	options: BuildModuleRoutesOptions,
): RouteSource[] {
	const { kernel } = options;

	const surfaces = (options.surfaces ?? ['api']).map((surface) =>
		routeSets(dependencies, options, surface),
	);

	// Every name of both surfaces is known before the first controller is constructed.
	for (const sets of surfaces) {
		for (const { routes, compile } of sets) {
			registerRouteSet(routes, compile);
		}
	}

	return surfaces.flatMap((sets) =>
		sets.flatMap(({ routes, compile }) => compileRouteSet(routes, { kernel, ...compile })),
	);
}

export { buildModuleRoutes };
