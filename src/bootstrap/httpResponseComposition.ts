import {
	CORE_HTTP_METRICS_TOKEN,
	CORE_TRACING_RUNTIME_TOKEN,
	LOGGER_TOKEN,
} from '#core/contracts/serviceTokens';
import { createCorsResponseHeaders } from '#core/http/corsMiddleware';
import { createCsrfSourceCheck } from '#core/http/csrfOriginPolicy';
import { createCsrfCheck, createCsrfResponsePolicy } from '#core/http/csrfProtection';
import type { FormRequestOptions } from '#core/http/formState';
import { createMetricsMiddleware } from '#core/http/metricsMiddleware';
import type { Middleware } from '#core/http/middleware';
import { resolveRequestId } from '#core/http/requestMetaContext';
import { createJsonErrorMiddleware, createWebErrorMiddleware } from '#core/http/response';
import { createSecurityHeadersMiddleware } from '#core/http/securityHeadersMiddleware';
import { createRequestLoggingMiddleware } from '#core/logging/requestLoggingMiddleware';
import {
	createCorrelationMiddleware,
	createTracingMiddleware,
} from '#core/tracing/tracingMiddleware';
import { CORE_WEB_ERROR_VIEW_TOKEN } from '#core/view/tokens';

import type { RuntimeSettings } from './config';
import type { AppDependencies } from './contracts';
import type { HttpPersistenceOptions } from './persistenceContracts';

/**
 * Production forms behind TLS offload see an http request URL. Without an explicit
 * CSRF_TARGET_ORIGIN, APP_URL's origin is accepted as their source too; boot fails when
 * neither gives an HTTP(S) origin.
 */
function productionAppOrigin(appUrl: string): string {
	let origin: string | undefined;

	try {
		const url = new URL(appUrl);

		origin = /^https?:$/.test(url.protocol) ? url.origin : undefined;
	} catch {
		origin = undefined;
	}

	if (!origin) {
		throw new TypeError(
			'Production CSRF needs CSRF_TARGET_ORIGIN or an HTTP(S) APP_URL to know the public origin.',
		);
	}

	return origin;
}

/** The checks of a form post, and what a page needs to return its visitor to the form. */
function createFormPolicy(
	{ appUrl, csrfTargetOrigin: targetOrigin }: RuntimeSettings,
	{ csrf: options, flash, production, workspaces }: HttpPersistenceOptions,
) {
	const csrf = {
		targetOrigin,
		...(production && targetOrigin === undefined
			? { appOrigin: productionAppOrigin(appUrl), ownHostOnly: workspaces }
			: {}),
		...options,
		exempt: false,
	};

	const forms: FormRequestOptions | undefined =
		flash && Object.freeze({ flash, acceptsOrigin: createCsrfSourceCheck(csrf) });

	return {
		forms,
		check: createCsrfCheck(csrf),
		exemptCheck: createCsrfCheck({ ...csrf, exempt: true }),
		response: createCsrfResponsePolicy(csrf),
	};
}

function createHttpResponseMiddleware(
	container: AppDependencies['container'],
	{ extensions, features, production, responsePolicy }: HttpPersistenceOptions,
	{ forms, response: csrf }: ReturnType<typeof createFormPolicy>,
	errorFormat: 'json' | 'web',
): Middleware[] {
	const cors = createCorsResponseHeaders(responsePolicy.cors);

	return [
		// The transport handles synthesized preflights after finding the route.
		createSecurityHeadersMiddleware(
			responsePolicy.securityHeaders,
			(request, headers) => {
				headers.set('x-request-id', resolveRequestId(request));
				cors(request, headers);
			},
			{
				// The web stack imposes no format: the route's surface, or the path where no route
				// matched, has decided before the stack runs.
				errorFormat: errorFormat === 'json' ? errorFormat : undefined,
				jsonErrorRenderer: extensions?.renderError,
				csrf,
			},
		),
		container.has(CORE_TRACING_RUNTIME_TOKEN)
			? createTracingMiddleware(container.resolve(CORE_TRACING_RUNTIME_TOKEN), {
					serverTiming: !production,
				})
			: createCorrelationMiddleware({ serverTiming: !production }),
		createMetricsMiddleware(container.resolve(CORE_HTTP_METRICS_TOKEN)),
		createRequestLoggingMiddleware(container.resolve(LOGGER_TOKEN)),
		// Commit and deferred listeners finish inside this boundary, before telemetry records the result.
		errorFormat === 'json'
			? createJsonErrorMiddleware()
			: createWebErrorMiddleware({
					enabled: features.viewsEnabled,
					production,
					forms,
					render: container.has(CORE_WEB_ERROR_VIEW_TOKEN)
						? container.resolve(CORE_WEB_ERROR_VIEW_TOKEN)
						: undefined,
				}),
	];
}

export { createFormPolicy, createHttpResponseMiddleware };
