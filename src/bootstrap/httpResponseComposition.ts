import {
	CORE_HTTP_METRICS_TOKEN,
	CORE_TRACING_RUNTIME_TOKEN,
	LOGGER_TOKEN,
} from '#core/contracts/serviceTokens';
import { createBodySizeLimitMiddleware } from '#core/http/bodySizeLimitMiddleware';
import { createCorsResponseHeaders, resolveCorsConfig } from '#core/http/corsMiddleware';
import { createCsrfSourceCheck, type CsrfSourceOrigins } from '#core/http/csrfOriginPolicy';
import { createCsrfCheck, createCsrfResponsePolicy } from '#core/http/csrfProtection';
import type { FormRequestOptions } from '#core/http/formState';
import { createMetricsMiddleware } from '#core/http/metricsMiddleware';
import type { Middleware } from '#core/http/middleware';
import { currentRequestMeta, resolveRequestId } from '#core/http/requestMetaContext';
import { createJsonErrorMiddleware, createWebErrorMiddleware } from '#core/http/response';
import { createSecurityHeadersMiddleware } from '#core/http/securityHeadersMiddleware';
import { createRequestLoggingMiddleware } from '#core/logging/requestLoggingMiddleware';
import { createTracingMiddleware } from '#core/tracing/tracingMiddleware';
import { CORE_WEB_ERROR_VIEW_TOKEN } from '#core/view/tokens';

import { APPLICATION_SETTINGS } from './config';
import type { AppDependencies } from './contracts';
import type { HttpPersistenceOptions } from './persistenceContracts';
import { resolveLoginRateLimit, resolveRegisterRateLimit } from './rateLimit';

/**
 * Production forms behind TLS offload see an http request URL. Without an explicit
 * CSRF_TARGET_ORIGIN, APP_URL's origin is accepted as their source too; boot fails when
 * neither gives an HTTP(S) origin.
 */
function productionAppOrigin(appUrl: string | undefined): string | undefined {
	if (appUrl === undefined) {
		return undefined;
	}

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

/** A page of this application, as the CSRF origin check reads one. */
function formOptions(
	flash: HttpPersistenceOptions['flash'],
	sources: CsrfSourceOrigins,
): FormRequestOptions | undefined {
	return (
		flash &&
		Object.freeze({
			flash,
			acceptsOrigin: createCsrfSourceCheck(sources),
		})
	);
}

/** Snapshot response configuration once, independently of route wrapping and persistence. */
function resolveHttpResponseSettings(
	dependencies: AppDependencies,
	http: HttpPersistenceOptions | undefined,
) {
	const config = dependencies.container.has(APPLICATION_SETTINGS)
		? dependencies.container.resolve(APPLICATION_SETTINGS)
		: undefined;

	// Features and the response policy come only from the caller's HTTP options.
	const features = http?.features;

	const emailVerificationRequired = features?.emailVerificationRequired ?? false;

	const viewsEnabled = features?.viewsEnabled ?? false;

	const etagEnabled = features?.etagEnabled ?? true;

	const policy = http?.responsePolicy;

	if (policy?.cors) {
		resolveCorsConfig(policy.cors);
	}

	const responsePolicy = Object.freeze({
		cors: policy?.cors
			? {
					allowedOrigins: [...(policy.cors.allowedOrigins ?? [])],
					additionalAllowedHeaders: [...(policy.cors.additionalAllowedHeaders ?? [])],
				}
			: undefined,
		securityHeaders: policy?.securityHeaders ?? {
			production: http?.production ?? true,
			frontendMode: viewsEnabled ? ('react' as const) : ('api' as const),
		},
		maxBodyBytes: policy?.maxBodyBytes ?? 1_048_576,
		rateLimitPerMinute: policy?.rateLimitPerMinute ?? 120,
		memoryThrottle: Object.freeze({ ...policy?.memoryThrottle }),
		namespace: policy?.namespace ?? 'strata',
		loginRateLimit: Object.freeze({ ...(policy?.loginRateLimit ?? resolveLoginRateLimit()) }),
		registerRateLimit: Object.freeze({
			...(policy?.registerRateLimit ?? resolveRegisterRateLimit()),
		}),
	});

	const targetOrigin = config?.csrfTargetOrigin;

	const production = http?.production ?? true;

	const csrf = {
		targetOrigin,
		...(production && targetOrigin === undefined
			? { appOrigin: productionAppOrigin(config?.appUrl), ownHostOnly: http?.tenancy === 'rls' }
			: {}),
		...http?.csrf,
		exempt: false,
	};

	return {
		renderError: http?.extensions?.renderError,
		production: http?.production ?? true,
		emailVerificationRequired,
		viewsEnabled,
		etagEnabled,
		responsePolicy,
		forms: formOptions(http?.flash, csrf),
		csrfCheck: createCsrfCheck(csrf),
		exemptCsrfCheck: createCsrfCheck({ ...csrf, exempt: true }),
		csrfResponse: createCsrfResponsePolicy(csrf),
	};
}

function createHttpResponseMiddleware(
	dependencies: AppDependencies,
	settings: ReturnType<typeof resolveHttpResponseSettings>,
	errorFormat: 'json' | 'web',
): Middleware[] {
	const cors = createCorsResponseHeaders(settings.responsePolicy.cors);

	const bodyLimit = createBodySizeLimitMiddleware(settings.responsePolicy.maxBodyBytes);

	return [
		// The transport handles synthesized preflights after finding the route.
		createSecurityHeadersMiddleware(
			settings.responsePolicy.securityHeaders,
			(request, headers) => {
				headers.set('x-request-id', resolveRequestId(request));
				cors(request, headers);
			},
			{
				// The web stack imposes no format: the route's surface, or the path where no route
				// matched, has decided before the stack runs.
				errorFormat: errorFormat === 'json' ? errorFormat : undefined,
				jsonErrorRenderer: settings.renderError,
				csrf: settings.csrfResponse,
			},
		),
		(request, next) => {
			const meta = currentRequestMeta();

			// The web transport enforces the selected route's own body limit.
			return meta.request === request && meta.transport ? next() : bodyLimit(request, next);
		},
		...(dependencies.container.has(CORE_TRACING_RUNTIME_TOKEN)
			? [
					createTracingMiddleware(dependencies.container.resolve(CORE_TRACING_RUNTIME_TOKEN), {
						serverTiming: !settings.production,
					}),
				]
			: []),
		createMetricsMiddleware(
			dependencies.container.has(CORE_HTTP_METRICS_TOKEN)
				? dependencies.container.resolve(CORE_HTTP_METRICS_TOKEN)
				: undefined,
		),
		createRequestLoggingMiddleware(
			dependencies.container.has(LOGGER_TOKEN)
				? dependencies.container.resolve(LOGGER_TOKEN)
				: undefined,
		),
		// Commit and deferred listeners finish inside this boundary, before telemetry records the result.
		errorFormat === 'json'
			? createJsonErrorMiddleware()
			: createWebErrorMiddleware({
					enabled: settings.viewsEnabled,
					production: settings.production,
					forms: settings.forms,
					render: dependencies.container.has(CORE_WEB_ERROR_VIEW_TOKEN)
						? dependencies.container.resolve(CORE_WEB_ERROR_VIEW_TOKEN)
						: undefined,
				}),
	];
}

export { createHttpResponseMiddleware, resolveHttpResponseSettings };
