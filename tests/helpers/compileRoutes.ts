import { buildModuleRoutes } from '../../src/bootstrap/buildModuleRoutes';
import type { AppDependencies } from '../../src/bootstrap/contracts';
import { createHttpKernel } from '../../src/bootstrap/httpKernel';
import { compileRoutes, type RouteSource } from '../../src/bootstrap/routeCompiler';

/** One declared map, compiled. */
export function compileMap(
	routes: RouteSource['routes'],
	{ metadata }: Pick<RouteSource, 'metadata'> = {},
) {
	return compileRoutes([{ name: 'routes', routes, ...(metadata ? { metadata } : {}) }]);
}

/** Several declared maps as one application, each named for the refusals. */
export function compileMaps(...maps: (RouteSource['routes'] | RouteSource)[]) {
	return compileRoutes(
		maps.map((map, index) =>
			typeof map.name === 'string'
				? (map as RouteSource)
				: { name: `routes ${index + 1}`, routes: map as RouteSource['routes'] },
		),
	);
}

/** The routes of the modules through a kernel of their own, compiled. */
export function moduleRoutes(
	dependencies: AppDependencies,
	options: Omit<Parameters<typeof buildModuleRoutes>[1], 'kernel'>,
) {
	return compileRoutes(
		buildModuleRoutes(dependencies, { ...options, kernel: createHttpKernel(dependencies) }),
	);
}

/** What a route factory of a test declares. */
export function declared(routes: RouteSource['routes']): RouteSource[] {
	return [{ name: 'test routes', routes }];
}
