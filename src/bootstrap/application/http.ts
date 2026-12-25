import { join } from 'node:path';

import {
	type AppDependencies,
	type AppRouteMap,
	assertAppDependenciesComplete,
} from '@getstrata/bootstrap/contracts';
import { createHealthRoutes, type HealthProbeRuntime } from '@getstrata/bootstrap/health';
import { createMetricsRoutes, type MetricsRuntime } from '@getstrata/bootstrap/metricsRoutes';
import { webServerResource } from '@getstrata/bootstrap/web/server';
import type { TransportDefinition } from '@getstrata/core/contracts/application';
import type { AppRouteDeclarations } from '@getstrata/core/contracts/di';
import { CORE_HTTP_METRICS_TOKEN } from '@getstrata/core/contracts/serviceTokens';
import type { JsonErrorRenderer } from '@getstrata/core/http/requestMetaContext';
import {
	type CredentialAdmission,
	throttleUnavailableResponse,
} from '@getstrata/core/http/throttleMiddleware';
import type { LogWriter } from '@getstrata/core/logging/logger';
import type { OpenApiOperation, OpenApiResponse } from '@getstrata/core/openapi/registeredRoute';
import type { WebErrorView } from '@getstrata/core/view';
import { CORE_WEB_ERROR_VIEW_TOKEN } from '@getstrata/core/view/tokens';
import type { Server } from 'bun';

import { createHttpKernel } from '../httpKernel';
import type { resolveHttpResponsePolicy } from '../httpResponsePolicy';
import { composeRouteMaps } from '../routeCompiler';
import { recordRouteContract } from '../routeContract';
import { PAGE_ASSETS_TOKEN } from '../viewProvider';

import type { AssemblyStep } from './assembly';
import type { BootstrapOptions } from './compose';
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
	healthProbes: () => HealthProbeRuntime;
	createMetrics?: () => MetricsRuntime;
	buildRoutes: (dependencies: AppDependencies) => AppRouteDeclarations;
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
	routes: object,
	contracts: Readonly<Record<string, OpenApiOperation>>,
) {
	return Object.fromEntries(
		Object.entries(routes).map(([path, handler]) => {
			const route = kernel.document(handler);

			recordRouteContract(route, [], undefined, contracts[path], handler);

			return [path, route];
		}),
	);
}

/** The scripts of the pages that hydrate. */
function pageAssetRoutes(
	kernel: ReturnType<typeof createHttpKernel>,
	asset: (request: Request) => Response,
): AppRouteDeclarations {
	return { '/_strata/pages/:file': { GET: kernel.document(asset) } };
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
	healthProbes,
	createMetrics,
	buildRoutes,
}: HttpAssemblyOptions) {
	let kernel!: ReturnType<typeof createHttpKernel>;

	const credentialAdmission: CredentialAdmission = (...args) =>
		kernel ? kernel.admitCredential(...args) : Promise.resolve(throttleUnavailableResponse());

	let server: Server<unknown> | undefined;

	let routes!: AppRouteMap;

	let errorView: WebErrorView | undefined;

	const assembly: AssemblyStep = {
		name: 'application.routes',
		async boot({ dependencies, onCleanup }) {
			assertAppDependenciesComplete(dependencies);
			kernel = createHttpKernel(dependencies);
			errorView = dependencies.container.has(CORE_WEB_ERROR_VIEW_TOKEN)
				? dependencies.container.resolve(CORE_WEB_ERROR_VIEW_TOKEN)
				: undefined;
			const metrics = createMetrics?.();

			if (metrics) {
				onCleanup(() => metrics.close(), 'drain');
			}

			const metricsToken = env.METRICS_TOKEN;

			routes = composeRouteMaps(
				documentRoutes(
					kernel,
					createHealthRoutes(dependencies, {
						pingOnHealth: true,
						healthFormat: 'text',
						probes: healthProbes(),
					}),
					probeContracts,
				),
				buildRoutes(dependencies),
				...(dependencies.container.has(PAGE_ASSETS_TOKEN)
					? [pageAssetRoutes(kernel, dependencies.container.resolve(PAGE_ASSETS_TOKEN))]
					: []),
				...(metrics
					? [
							documentRoutes(
								kernel,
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
			);
		},
	};

	const transport: TransportDefinition = {
		name: 'application.http',
		async setup(scope) {
			const maintenance = await scope.acquire(maintenanceResource(root));

			// Provider boot assembles routes before any transport setup.
			server = await scope.acquire(
				webServerResource({
					maintenance,
					logger,
					port: serverOptions?.port ?? config.port,
					requestDeadlineMs: serverOptions?.requestDeadlineMs,
					idleConnectionGraceMs: serverOptions?.idleConnectionGraceMs,
					native: {
						...(config.hostname ? { hostname: config.hostname } : {}),
						...serverOptions?.native,
					},
					// Resolved once at boot; the server reads no environment of its own.
					responsePolicy,
					applicationRoot: root,
					routes,
					errorView,
					renderJsonError,
					publicDir: join(root, 'public'),
					enter: (request, handler) => kernel.run(request, handler),
					missingPage: (request, handler) => kernel.runMissingPage(request, handler),
					respond: (request, handler) => kernel.runPublic(request, handler),
				}),
			);
		},
	};

	return {
		assembly,
		transport,
		credentialAdmission,
		get server() {
			return server;
		},
		get routes() {
			return routes;
		},
	};
}
