import { withMiddleware } from '@getstrata/core/http/routeMiddleware';
import { apiPrefix as configuredApiPrefix } from '@getstrata/core/runtime/appKeyPrefix';

import { identityModes, scimMiddleware } from '#strata-http-route';

import { createApplicationCachedJson } from './cachedJson';
import { APP_API_PREFIX_CONFIG_KEY, CORE_CONFIG_TOKEN } from './config';
import type { AppDependencies, AppModule, AppRouteMap } from './contracts';
import { createHttpKernel } from './httpKernel';
import { enterModuleRoutes } from './moduleRouteMiddleware';
import { createModuleServices } from './moduleServices';
import type { RouteSource } from './routeCompiler';
import { compileRoutePlan } from './routeCompiler';
import { publishRoutePlan } from './routeMetadata';

interface BuildModuleRoutesOptions {
	apiPrefix?: string;
	modules: readonly AppModule[];
}

function buildModuleRoutes(
	dependencies: AppDependencies,
	options: BuildModuleRoutesOptions,
): AppRouteMap {
	const { apiPrefix = '', modules } = options;

	const { container } = dependencies;

	const configuration = container.has(CORE_CONFIG_TOKEN)
		? container.resolve(CORE_CONFIG_TOKEN)
		: undefined;

	const modulePrefix = apiPrefix
		? ''
		: (configuration?.get<string>(APP_API_PREFIX_CONFIG_KEY) ?? configuredApiPrefix());

	const kernel = createHttpKernel(dependencies);

	const middleware = kernel.group('api');

	const cachedJson = createApplicationCachedJson(dependencies);

	const services = createModuleServices(dependencies);

	const sources: RouteSource[] = [];

	for (const module of modules) {
		if (!module.routes && !module.openApi) {
			continue;
		}

		sources.push({
			name: module.name,
			routes:
				module.routes?.({ dependencies, services, cachedJson, kernel, apiPrefix: modulePrefix }) ??
				{},
			metadata: module.openApi,
			middleware: ['global', 'api'],
		});
	}

	const plan = compileRoutePlan(sources, apiPrefix);

	// Module API routes count each request once against the application throttle, however
	// many API wrappers a handler nests.
	const routes = enterModuleRoutes(plan.routes, (callback) =>
		kernel.composed(
			withMiddleware(...middleware)(callback),
			'json',
			identityModes(callback),
			scimMiddleware(callback),
			true,
		),
	);

	return publishRoutePlan(plan, routes);
}

export type { BuildModuleRoutesOptions };
export { buildModuleRoutes };
