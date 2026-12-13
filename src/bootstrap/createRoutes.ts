import { jsonResponse } from '@getstrata/core/http/response';
import { notFoundHtmlResponse } from '@getstrata/core/view';
import { CORE_WEB_ERROR_VIEW_TOKEN } from '@getstrata/core/view/tokens';

import index from '../../index.html';

import { buildModuleRoutes } from './buildModuleRoutes';
import { CORE_CONFIG_TOKEN } from './config';
import type { AppDependencies, AppRouteMap } from './contracts';
import { mergeWebRoutes } from './createWebRoutes';
import { createHealthRoutes } from './health';
import { HTTP_PERSISTENCE_OPTIONS } from './httpPersistence';
import { createMetricsRoutes, type MetricsRoutesOptions } from './metricsRoutes';
import type { HttpPersistenceOptions } from './persistenceContracts';
import { compileRoutePlan } from './routeCompiler';

function createRoutes(
	dependencies: AppDependencies,
	authorization?: MetricsRoutesOptions['authorization'],
): AppRouteMap {
	// Preserve the framework fixture route map; product prefixes belong to generated apps.
	const apiPrefix = '';

	const { container } = dependencies;

	const http = container.has(HTTP_PERSISTENCE_OPTIONS)
		? container.resolve(HTTP_PERSISTENCE_OPTIONS)
		: undefined;

	const config = container.has(CORE_CONFIG_TOKEN)
		? container.resolve(CORE_CONFIG_TOKEN)
		: undefined;

	const features =
		http?.features ?? config?.get<HttpPersistenceOptions['features']>('http.features');

	const viewsEnabled = features?.viewsEnabled ?? false;

	const renderError = dependencies.container.has(CORE_WEB_ERROR_VIEW_TOKEN)
		? dependencies.container.resolve(CORE_WEB_ERROR_VIEW_TOKEN)
		: undefined;

	const wrappedModuleRoutes = buildModuleRoutes(dependencies, {
		apiPrefix,
		modules: [],
	});

	const healthRoutes = { ...createHealthRoutes(dependencies) };

	const metricsRoutes = createMetricsRoutes({ authorization });

	const notFoundApiPath = `${apiPrefix || '/api'}/*`;

	const fallbackRoutes: AppRouteMap = {
		[notFoundApiPath]: async () => {
			return jsonResponse({ error: 'Not Found' }, { status: 404 });
		},
		'/*': async () => {
			if (viewsEnabled) {
				return notFoundHtmlResponse(undefined, renderError);
			}

			return jsonResponse({ error: 'Not Found' }, { status: 404 });
		},
	};

	const basePlan = compileRoutePlan([
		{ name: 'health', routes: healthRoutes },
		{ name: 'metrics', routes: metricsRoutes },
		{ name: 'index', routes: viewsEnabled ? {} : { '/': index } },
		{ name: 'API modules', routes: wrappedModuleRoutes },
		{ name: 'fallbacks', routes: fallbackRoutes },
	]);

	return mergeWebRoutes(dependencies, basePlan.routes, { viewsEnabled });
}

export { createRoutes };
