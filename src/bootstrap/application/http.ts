import { join } from 'node:path';

import {
	type AppDependencies,
	type AppRouteDeclarations,
	type AppRouteMap,
	assertAppDependenciesComplete,
	type ServiceProvider,
} from '@getstrata/bootstrap/contracts';
import { createHealthRoutes, type HealthProbeRuntime } from '@getstrata/bootstrap/health';
import { createHttpKernel } from '@getstrata/bootstrap/httpKernel';
import { createMetricsRoutes, type MetricsRuntime } from '@getstrata/bootstrap/metricsRoutes';
import { composeRouteMaps } from '@getstrata/bootstrap/routePlan';
import { webServerResource } from '@getstrata/bootstrap/web/server';
import type { TransportDefinition } from '@getstrata/core/contracts/application';
import { CORE_HTTP_METRICS_TOKEN } from '@getstrata/core/contracts/serviceTokens';
import type { JsonErrorRenderer } from '@getstrata/core/http/requestMetaContext';
import {
	type CredentialAdmission,
	throttleUnavailableResponse,
} from '@getstrata/core/http/throttleMiddleware';
import type { LogWriter } from '@getstrata/core/logging/logger';
import type { WebErrorView } from '@getstrata/core/view';
import { CORE_WEB_ERROR_VIEW_TOKEN } from '@getstrata/core/view/tokens';
import type { Server } from 'bun';

import type { BootstrapOptions } from '../application';
import type { resolveHttpResponsePolicy } from '../httpResponsePolicy';

import type { ApplicationConfig } from './config';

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

	const assembly: ServiceProvider = {
		name: 'starter.routes',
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

			routes = composeRouteMaps(
				Object.fromEntries(
					Object.entries(
						createHealthRoutes(dependencies, {
							pingOnHealth: true,
							healthFormat: 'text',
							probes: healthProbes(),
						}),
					).map(([path, handler]) => [path, kernel.document(handler)]),
				),
				buildRoutes(dependencies),
				...(metrics
					? [
							Object.fromEntries(
								Object.entries(
									createMetricsRoutes({
										...metrics.options,
										registry: dependencies.container.resolve(CORE_HTTP_METRICS_TOKEN),
										authorization: { token: env.METRICS_TOKEN, production },
									}),
								).map(([path, handler]) => [path, kernel.document(handler)]),
							),
						]
					: []),
			);
		},
	};

	const transport: TransportDefinition = {
		name: 'starter.http',
		async setup(scope) {
			// Provider boot assembles routes before any transport setup.
			server = await scope.acquire(
				webServerResource({
					logger,
					port: serverOptions?.port ?? config.port,
					requestDeadlineMs: serverOptions?.requestDeadlineMs,
					native: {
						maxRequestBodySize: responsePolicy.maxBodyBytes,
						...(config.hostname ? { hostname: config.hostname } : {}),
						...serverOptions?.native,
					},
					// Resolved once at boot; the server reads no environment of its own.
					responsePolicy,
					routes,
					errorView,
					renderJsonError,
					publicDir: join(root, 'public'),
					enter: (request, handler) => kernel.run(request, handler),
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
