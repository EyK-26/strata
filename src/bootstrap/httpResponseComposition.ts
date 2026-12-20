import {
	CORE_HTTP_METRICS_TOKEN,
	CORE_LOGGER_TOKEN,
	CORE_TRACING_RUNTIME_TOKEN,
} from '@getstrata/core/contracts/serviceTokens';
import { createBodySizeLimitMiddleware } from '@getstrata/core/http/bodySizeLimitMiddleware';
import { createCorsResponseHeaders, resolveCorsConfig } from '@getstrata/core/http/corsMiddleware';
import { createCsrfLifecycle, createCsrfMiddleware } from '@getstrata/core/http/csrfMiddleware';
import { createMetricsMiddleware } from '@getstrata/core/http/metricsMiddleware';
import type { Middleware } from '@getstrata/core/http/middleware';
import {
	currentRequestMeta,
	resolveRequestId,
	runWithRequestMeta,
} from '@getstrata/core/http/requestMetaContext';
import { createJsonErrorMiddleware, createWebErrorMiddleware } from '@getstrata/core/http/response';
import { createSecurityHeadersMiddleware } from '@getstrata/core/http/securityHeadersMiddleware';
import { createRequestLoggingMiddleware } from '@getstrata/core/logging/requestLoggingMiddleware';
import { createTracingMiddleware } from '@getstrata/core/tracing/tracingMiddleware';
import { CORE_WEB_ERROR_VIEW_TOKEN } from '@getstrata/core/view/tokens';

import { CORE_CONFIG_TOKEN, CSRF_TARGET_ORIGIN_CONFIG_KEY } from './config';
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

/** Snapshot response configuration once, independently of route wrapping and persistence. */
function resolveHttpResponseSettings(
	dependencies: AppDependencies,
	http: HttpPersistenceOptions | undefined,
) {
	const config = dependencies.container.has(CORE_CONFIG_TOKEN)
		? dependencies.container.resolve(CORE_CONFIG_TOKEN)
		: undefined;

	// Features and the response policy come only from the caller's HTTP options.
	const features = http?.features;

	const emailVerificationRequired = features?.emailVerificationRequired ?? false;

	const viewsEnabled = features?.viewsEnabled ?? false;

	const publicReadsEnabled = features?.publicReadsEnabled ?? false;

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

	const targetOrigin = config?.get<string>(CSRF_TARGET_ORIGIN_CONFIG_KEY);

	const production = http?.production ?? true;

	const csrf = {
		targetOrigin,
		...(production && targetOrigin === undefined
			? { appOrigin: productionAppOrigin(config?.get<string>('app.url')) }
			: {}),
		...http?.csrf,
		exempt: false,
	};

	const configuredCsrfMiddleware = createCsrfMiddleware(csrf);

	return {
		renderError: http?.extensions?.renderError,
		production: http?.production ?? true,
		emailVerificationRequired,
		viewsEnabled,
		publicReadsEnabled,
		etagEnabled,
		responsePolicy,
		configuredCsrfMiddleware,
		exemptCsrfMiddleware: createCsrfMiddleware({ ...csrf, exempt: true }),
		csrfLifecycle: createCsrfLifecycle(csrf),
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
		createSecurityHeadersMiddleware(settings.responsePolicy.securityHeaders, (request, headers) => {
			headers.set('x-request-id', resolveRequestId(request));
			cors(request, headers);
		}),
		...(settings.renderError
			? [
					(async (request, next) =>
						await runWithRequestMeta(
							{
								...currentRequestMeta(),
								request,
								jsonErrorRenderer: settings.renderError,
							},
							next,
						)) satisfies Middleware,
				]
			: []),
		(request, next) => {
			const meta = currentRequestMeta();

			return meta.request === request && meta.transportBodyLimitEnforced
				? next()
				: bodyLimit(request, next);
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
			dependencies.container.has(CORE_LOGGER_TOKEN)
				? dependencies.container.resolve(CORE_LOGGER_TOKEN)
				: undefined,
		),
		settings.csrfLifecycle,
		// Commit and deferred listeners finish inside this boundary, before telemetry records the result.
		errorFormat === 'json'
			? createJsonErrorMiddleware()
			: createWebErrorMiddleware({
					enabled: settings.viewsEnabled,
					production: settings.production,
					render: dependencies.container.has(CORE_WEB_ERROR_VIEW_TOKEN)
						? dependencies.container.resolve(CORE_WEB_ERROR_VIEW_TOKEN)
						: undefined,
				}),
	];
}

export { createHttpResponseMiddleware, resolveHttpResponseSettings };
