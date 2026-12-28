import { join } from 'node:path';

import type { Server } from 'bun';

import type { ProviderScope, TransportDefinition } from '#core/contracts/application';
import { CORE_HTTP_METRICS_TOKEN } from '#core/contracts/serviceTokens';
import type { JsonErrorRenderer } from '#core/http/requestMetaContext';
import type { LogWriter } from '#core/logging/logger';
import type { OpenApiOperation, OpenApiResponse } from '#core/openapi/registeredRoute';
import { type FrontendMode, isViewsMode } from '#core/runtime/frontendMode';
import { CORE_WEB_ERROR_VIEW_TOKEN } from '#core/view/tokens';
import type { WebErrorView } from '#core/view/webErrorView';

import { buildModuleRoutes } from '../buildModuleRoutes';
import { APPLICATION_SETTINGS } from '../config';
import type { AppDependencies, AppModule, AppRouteMap } from '../contracts';
import { createHealthRoutes, HEALTH_PROBES_TOKEN } from '../health';
import { createHttpKernel, type HttpKernel } from '../httpKernel';
import type { resolveHttpResponsePolicy } from '../httpResponsePolicy';
import { createMetricsRoutes, type MetricsRuntime } from '../metricsRoutes';
import { compileRoutes, type RouteSource } from '../routeCompiler';
import { PAGE_ASSETS_TOKEN } from '../viewProvider';
import { type HttpTransport, webServerResource } from '../web/server';

import type { BootstrapOptions } from './boot';
import type { ApplicationConfig } from './config';
import { maintenanceResource } from './maintenance';

interface HttpAssemblyOptions {
	env: NonNullable<BootstrapOptions['environment']>;
	config: ApplicationConfig;
	production: boolean;
	root: string;
	logger: LogWriter;
	responsePolicy: ReturnType<typeof resolveHttpResponsePolicy>;
	renderJsonError?: JsonErrorRenderer;
	serverOptions: BootstrapOptions['server'];
	createMetrics?: () => MetricsRuntime;
	buildRoutes: (
		dependencies: AppDependencies,
		kernel: ReturnType<typeof createHttpKernel>,
	) => readonly RouteSource[];
	/** Refuses a compiled map the application's definition does not allow. */
	assertRoutes?: (routes: AppRouteMap) => void;
}

function probeResponse(description: string, value: string, json = false): OpenApiResponse {
	return {
		description,
		headers: { 'Cache-Control': { schema: { const: 'no-store' } } },
		content: json
			? {
					'application/json': {
						schema: {
							type: 'object',
							properties: { status: { const: value }, checks: { type: 'object' } },
							required: ['status'],
						},
					},
				}
			: { 'text/plain': { schema: { const: value } } },
	};
}

const probeContracts: Readonly<Record<string, OpenApiOperation>> = {
	'/live': { responses: { 200: probeResponse('HTTP process is responding', 'ok') } },
	'/health': {
		responses: {
			200: probeResponse('Dependencies are healthy', 'ok'),
			503: probeResponse('A dependency is unavailable', 'degraded'),
		},
	},
	'/ready': {
		responses: {
			200: probeResponse('Dependencies and schema are ready', 'ready', true),
			503: probeResponse('Service is unavailable', 'not_ready', true),
		},
	},
};

function documentRoutes(
	kernel: ReturnType<typeof createHttpKernel>,
	name: string,
	routes: object,
	contracts: Readonly<Record<string, OpenApiOperation>>,
): RouteSource {
	return {
		name,
		routes: Object.fromEntries(
			Object.entries(routes).map(([path, handler]) => [path, kernel.document(handler)]),
		),
		metadata: Object.fromEntries(
			Object.entries(contracts).map(([path, contract]) => [path, { GET: contract }]),
		),
	};
}

/** The scripts of the pages that hydrate. */
function pageAssetRoutes(
	kernel: ReturnType<typeof createHttpKernel>,
	asset: (request: Request) => Response,
): RouteSource {
	return {
		name: 'page scripts',
		routes: { '/_strata/pages/:file': { GET: kernel.document(asset) } },
	};
}

/** Assemble handlers during provider boot. Acquire the listener only in HTTP mode. */
export function createHttpAssembly({
	env,
	config,
	production,
	root,
	logger,
	responsePolicy,
	renderJsonError,
	serverOptions,
	createMetrics,
	buildRoutes,
	assertRoutes,
}: HttpAssemblyOptions) {
	let kernel!: ReturnType<typeof createHttpKernel>;

	let server: Server<unknown> | undefined;

	let routes!: AppRouteMap;

	let errorView: WebErrorView | undefined;

	/** The kernel and every route, once the application's services exist. */
	async function assemble(dependencies: AppDependencies, scope: ProviderScope) {
		kernel = createHttpKernel(dependencies);
		errorView = dependencies.container.has(CORE_WEB_ERROR_VIEW_TOKEN)
			? dependencies.container.resolve(CORE_WEB_ERROR_VIEW_TOKEN)
			: undefined;
		const metrics = createMetrics?.();

		if (metrics) {
			await scope.acquire({
				name: 'http.metrics',
				open: () => ({ ok: true, value: metrics }),
				drain: () => metrics.close(),
				close: () => {},
			});
		}

		const metricsToken = env.METRICS_TOKEN;

		const compiled = compileRoutes([
			documentRoutes(
				kernel,
				'health probes',
				createHealthRoutes(dependencies.container.resolve(HEALTH_PROBES_TOKEN), {
					debug: dependencies.container.resolve(APPLICATION_SETTINGS).debug,
				}),
				probeContracts,
			),
			...buildRoutes(dependencies, kernel),
			...(dependencies.container.has(PAGE_ASSETS_TOKEN)
				? [pageAssetRoutes(kernel, dependencies.container.resolve(PAGE_ASSETS_TOKEN))]
				: []),
			...(metrics
				? [
						documentRoutes(
							kernel,
							'metrics',
							createMetricsRoutes({
								...metrics.options,
								registry: dependencies.container.resolve(CORE_HTTP_METRICS_TOKEN),
								authorization: { token: metricsToken, production },
							}),
							{
								'/metrics': {
									summary: 'Scrape Prometheus metrics',
									...(metricsToken ? { security: [{ metricsBearerAuth: [] }] } : {}),
									responses: {
										...(metricsToken || !production
											? {
													200: {
														description: 'Prometheus metrics',
														content: {
															'text/plain; version=0.0.4': { schema: { type: 'string' } },
														},
														headers: { 'Cache-Control': { schema: { const: 'no-store' } } },
													},
												}
											: {}),
										...(metricsToken || production
											? { 404: { description: 'Scrape unavailable' } }
											: {}),
									},
								},
							},
						),
					]
				: []),
		]);

		assertRoutes?.(compiled);
		routes = compiled;
	}

	/** What answers this application's requests, over the socket or in process. */
	function answering(): HttpTransport {
		return {
			logger,
			// Resolved once at boot; the server reads no environment of its own.
			policy: responsePolicy,
			applicationRoot: root,
			routes,
			errorView,
			renderJsonError,
			publicDirectory: join(root, 'public'),
			missingPage: (request, page) => kernel.runMissingPage(request, page),
			respond: (request, work) => kernel.respond(request, work),
		};
	}

	const transport: TransportDefinition = {
		name: 'application.http',
		async setup(scope) {
			const maintenance = await scope.acquire(maintenanceResource(root));

			const hostname = serverOptions?.hostname ?? config.hostname;

			// Provider boot assembles routes before any transport setup.
			server = await scope.acquire(
				webServerResource({
					...answering(),
					maintenance,
					port: serverOptions?.port ?? config.port,
					...(hostname ? { hostname } : {}),
					deadlineMs: serverOptions?.deadlineMs,
					idleGraceMs: serverOptions?.idleGraceMs,
				}),
			);
		},
	};

	return {
		assemble,
		answering,
		transport,
		get server() {
			return server;
		},
		get routes() {
			return routes;
		},
	};
}

/** The routes of the modules, and of the application as the last of them. */
export function buildApplicationRoutes(
	dependencies: AppDependencies,
	modules: readonly AppModule[],
	options: { kernel: HttpKernel; frontend: FrontendMode; inspecting?: boolean },
): RouteSource[] {
	const views = isViewsMode(options.frontend);

	return buildModuleRoutes(dependencies, {
		kernel: options.kernel,
		modules,
		surfaces: views ? ['web', 'api'] : ['api'],
		inspecting: options.inspecting,
	});
}
