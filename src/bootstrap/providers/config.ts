import { isEmailVerificationRequired } from '@getstrata/core/auth/emailVerification';
import { resolveEnv, validateEnv } from '@getstrata/core/config/envSchema';
import {
	CORE_HTTP_METRICS_TOKEN,
	CORE_JSON_RESPONSE_POLICY_TOKEN,
	CORE_LOGGER_TOKEN,
} from '@getstrata/core/contracts/serviceTokens';
import { resolveMaxBodyBytes } from '@getstrata/core/http/bodySizeLimitMiddleware';
import { type CorsOptions, resolveCorsConfig } from '@getstrata/core/http/corsMiddleware';
import { type ProxyTrust, proxyTrustFromEnvironment } from '@getstrata/core/http/proxyTrust';
import { resolveMaxUploadBytes } from '@getstrata/core/http/uploads';
import { PrometheusRegistry } from '@getstrata/core/metrics/prometheus';
import { type QueueConfig, resolveQueueConfig } from '@getstrata/core/queue/queueConfig';
import { effectiveAppEnv, envFlagEnabled, isProductionEnv } from '@getstrata/core/runtime/appEnv';
import { apiPrefix } from '@getstrata/core/runtime/appKeyPrefix';
import { type FrontendMode, parseFrontendMode } from '@getstrata/core/runtime/frontendMode';
import { resolveDefaultTokenExpiryDays } from '@getstrata/core/security/tokenExpiry';

import { loadApplicationConfig } from '../application/config';
import { createApplicationLogging } from '../application/logging';
import { cacheStoreOptionsFromEnvironment } from '../cacheStoreOptions';
import {
	APP_API_PREFIX_CONFIG_KEY,
	APP_PORT_CONFIG_KEY,
	CACHE_DRIVER_CONFIG_KEY,
	CACHE_MAX_ENTRIES_CONFIG_KEY,
	CACHE_TTL_MS_CONFIG_KEY,
	CORE_CONFIG_TOKEN,
	CSRF_TARGET_ORIGIN_CONFIG_KEY,
	DATABASE_URL_CONFIG_KEY,
	REDIS_URL_CONFIG_KEY,
} from '../config';
import type { ServiceProvider } from '../contracts';
import { assertDatabaseUrlNamesDriver } from '../databaseCommands';
import { appConfigKeys, frameworkEnvSchema } from '../env';
import type { HttpPersistenceOptions } from '../persistenceContracts';
import {
	rateLimitEnvSchema,
	resolveApiRateLimitPerMinute,
	resolveLoginRateLimit,
	resolveRegisterRateLimit,
} from '../rateLimit';

/** Entrypoint adapter: resolve once from the owning application's environment snapshot. */
function resolveHttpResponsePolicy(
	source: Readonly<Record<string, string | undefined>>,
): NonNullable<HttpPersistenceOptions['responsePolicy']> & {
	/** Proxies whose forwarded headers the web server believes; applied at transport entry. */
	readonly proxyTrust: ProxyTrust;
	/** Streaming upload limit; unset MAX_UPLOAD_BYTES follows MAX_REQUEST_BODY_BYTES. */
	readonly maxUploadBytes: number;
	readonly securityHeaders: Readonly<{ frontendMode: FrontendMode; production: boolean }>;
} {
	const cors: CorsOptions = Object.freeze({
		allowedOrigins: Object.freeze(
			(
				source.CORS_ALLOWED_ORIGINS ??
				(source.APP_URL?.trim() || 'http://localhost:3000').replace(/\/$/, '')
			)
				.split(',')
				.map((origin) => origin.trim())
				.filter(Boolean),
		),
		additionalAllowedHeaders: Object.freeze(
			source.CORS_ADDITIONAL_ALLOWED_HEADERS?.trim()
				? source.CORS_ADDITIONAL_ALLOWED_HEADERS.split(',').map((name) => name.trim())
				: [],
		),
	});

	resolveCorsConfig(cors);

	return Object.freeze({
		cors,
		securityHeaders: Object.freeze({
			frontendMode: parseFrontendMode(source.FRONTEND_MODE),
			production: isProductionEnv(source),
		}),
		maxBodyBytes: resolveMaxBodyBytes(source.MAX_REQUEST_BODY_BYTES),
		maxUploadBytes: resolveMaxUploadBytes(
			source.MAX_UPLOAD_BYTES?.trim() || source.MAX_REQUEST_BODY_BYTES?.trim(),
		),
		rateLimitPerMinute: resolveApiRateLimitPerMinute(source),
		memoryThrottle: Object.freeze({
			maxBuckets: resolveEnv(rateLimitEnvSchema, source).THROTTLE_MAX_BUCKETS,
		}),
		namespace: source.APP_KEY_PREFIX?.trim() || 'strata',
		proxyTrust: proxyTrustFromEnvironment(source),
		loginRateLimit: Object.freeze(resolveLoginRateLimit(source)),
		registerRateLimit: Object.freeze(resolveRegisterRateLimit(source)),
	});
}

/** Both context providers and defineApp publish the settings used to build their resources. */
export function applicationConfigValues({
	source,
	app,
	cache,
	queue,
}: {
	source: Readonly<Record<string, string | undefined>>;
	app: ReturnType<typeof loadApplicationConfig>;
	cache: ReturnType<typeof cacheStoreOptionsFromEnvironment>;
	queue: Pick<QueueConfig, 'driver'>;
}) {
	return Object.freeze({
		[DATABASE_URL_CONFIG_KEY]: app.databaseUrl,
		[APP_PORT_CONFIG_KEY]: app.port,
		[CACHE_TTL_MS_CONFIG_KEY]: cache.ttlMs,
		[CACHE_MAX_ENTRIES_CONFIG_KEY]: cache.maxEntries,
		[CACHE_DRIVER_CONFIG_KEY]: cache.driver,
		[REDIS_URL_CONFIG_KEY]: source.REDIS_URL ?? '',
		'logging.level': app.logLevel,
		'app.debug': source.APP_DEBUG === 'true',
		'app.url': app.appUrl,
		[APP_API_PREFIX_CONFIG_KEY]: apiPrefix(source),
		'queue.driver': queue.driver,
		...(source.CSRF_TARGET_ORIGIN !== undefined
			? { [CSRF_TARGET_ORIGIN_CONFIG_KEY]: source.CSRF_TARGET_ORIGIN }
			: {}),
	});
}

/** Validate once and share the resolved settings with the providers that construct stores. */
function resolveCoreProviderConfig(
	input: Readonly<Record<string, string | undefined>>,
	resolvedQueue?: Readonly<QueueConfig>,
) {
	const source = Object.freeze({ ...input });

	validateEnv(frameworkEnvSchema, source);

	const app = loadApplicationConfig(source);

	assertDatabaseUrlNamesDriver(
		app.databaseUrl,
		source.APP_DATABASE_URL?.trim() ? 'APP_DATABASE_URL' : 'DATABASE_URL',
	);

	const cache = cacheStoreOptionsFromEnvironment(source);

	const queue = resolvedQueue ? Object.freeze({ ...resolvedQueue }) : resolveQueueConfig(source);

	const values = Object.freeze({
		...applicationConfigValues({ source, app, cache, queue }),
		'http.responsePolicy': resolveHttpResponsePolicy({ ...source, APP_URL: app.appUrl }),
		'http.features': Object.freeze({
			emailVerificationRequired: isEmailVerificationRequired(source),
			viewsEnabled: source.FRONTEND_MODE === 'react',
			publicReadsEnabled: source.FEATURE_PUBLIC_READS === 'true',
			etagEnabled: source.FEATURE_ETAG !== 'false',
		}),
		'http.uploadPolicy': Object.freeze({
			maxBytes: resolveMaxUploadBytes(
				source.MAX_UPLOAD_BYTES?.trim() || source.MAX_REQUEST_BODY_BYTES?.trim(),
			),
			allowUnknownMime: envFlagEnabled(source.UPLOAD_ALLOW_UNKNOWN_MIME),
		}),
		'auth.defaultTokenExpiryDays': resolveDefaultTokenExpiryDays(
			source.API_TOKEN_DEFAULT_EXPIRY_DAYS,
		),
		'app.name': source.APP_NAME?.trim() || 'Strata',
		'app.env': effectiveAppEnv(source),
		'auth.allowDevHeaders': envFlagEnabled(source.AUTH_DEV_HEADERS),
		'queue.maxAttempts': queue.maxAttempts,
		'queue.backoffMs': queue.backoffMs,
	});

	const provider: ServiceProvider = Object.freeze({
		name: 'core.config',
		register({
			container,
			config,
			onCleanup,
		}: Parameters<NonNullable<ServiceProvider['register']>>[0]) {
			if (!container.has(CORE_LOGGER_TOKEN)) {
				const logging = createApplicationLogging(source);

				onCleanup(() => logging.sink.close(), 'close');
				onCleanup(() => logging.sink.flush(), 'flush');
				logging.sink.start();
				container.set(CORE_LOGGER_TOKEN, logging.logger);
			}

			if (!container.has(CORE_HTTP_METRICS_TOKEN)) {
				container.set(CORE_HTTP_METRICS_TOKEN, new PrometheusRegistry());
			}

			container.set(CORE_CONFIG_TOKEN, config);
			container.set(
				CORE_JSON_RESPONSE_POLICY_TOKEN,
				Object.freeze({ etagEnabled: source.FEATURE_ETAG !== 'false' }),
			);
			for (const [key, value] of Object.entries(values)) {
				config.set(key, value);
			}
		},
	});

	return Object.freeze({ provider, cache, queue });
}

function createConfigProvider(
	input: Readonly<Record<string, string | undefined>>,
): ServiceProvider {
	return resolveCoreProviderConfig(input).provider;
}

export {
	appConfigKeys,
	createConfigProvider,
	resolveCoreProviderConfig,
	resolveHttpResponsePolicy,
};
