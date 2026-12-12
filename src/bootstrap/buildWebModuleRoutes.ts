import { createApplicationCachedJson } from './cachedJson';
import type { AppDependencies, AppModule, AppRouteMap } from './contracts';
import { createHttpKernel } from './httpKernel';
import { enterModuleRoutes } from './moduleRouteMiddleware';
import { createModuleServices } from './moduleServices';
import type { RouteSource } from './routeCompiler';
import { compileRoutePlan } from './routeCompiler';
import { publishRoutePlan } from './routeMetadata';

interface BuildWebModuleRoutesOptions {
	modules: readonly AppModule[];
	seedRoutes?: Record<string, unknown>;
}

function buildWebModuleRoutes(
	dependencies: AppDependencies,
	options: BuildWebModuleRoutesOptions,
): AppRouteMap {
	const { modules, seedRoutes = {} } = options;

	const kernel = createHttpKernel(dependencies);

	const cachedJson = createApplicationCachedJson(dependencies);

	const services = createModuleServices(dependencies);

	const sources: RouteSource[] = [
		{ name: 'seed routes', routes: seedRoutes, middleware: ['global', 'web'] },
	];

	for (const module of modules) {
		if (!module.webRoutes) {
			continue;
		}

		sources.push({
			name: module.name,
			routes: module.webRoutes({ dependencies, services, cachedJson, kernel }),
			middleware: ['global', 'web'],
		});
	}

	const plan = compileRoutePlan(sources);

	const routes = enterModuleRoutes(plan.routes, (callback) => kernel.composed(callback, 'web'));

	return publishRoutePlan(plan, routes);
}

export type { BuildWebModuleRoutesOptions };
export { buildWebModuleRoutes };
