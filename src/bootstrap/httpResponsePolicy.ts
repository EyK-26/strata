import { resolveEnv } from '#core/config/envSchema';
import { resolveMaxBodyBytes } from '#core/http/bodySizeLimitMiddleware';
import { type CorsOptions, resolveCorsConfig } from '#core/http/corsMiddleware';
import { type ProxyTrust, proxyTrustFromEnvironment } from '#core/http/proxyTrust';
import { resolveMaxUploadBytes } from '#core/http/uploads';
import { isDevelopmentEnv, isProductionEnv } from '#core/runtime/appEnv';
import { appKeyPrefix } from '#core/runtime/appKeyPrefix';
import { type FrontendMode, parseFrontendMode } from '#core/runtime/frontendMode';

import type { HttpPersistenceOptions } from './persistenceContracts';
import {
	rateLimitEnvSchema,
	resolveApiRateLimitPerMinute,
	resolveLoginRateLimit,
	resolveRegisterRateLimit,
} from './rateLimit';

type ResponsePolicy = NonNullable<HttpPersistenceOptions['responsePolicy']>;

/** Entrypoint adapter: resolve once from the owning application's environment snapshot. */
export function resolveHttpResponsePolicy(
	source: Readonly<Record<string, string | undefined>>,
): ResponsePolicy &
	Required<Pick<ResponsePolicy, 'loginRateLimit' | 'namespace'>> & {
		/** Proxies whose forwarded headers the web server believes; applied at transport entry. */
		readonly proxyTrust: ProxyTrust;
		/** Streaming upload limit; unset MAX_UPLOAD_BYTES follows MAX_REQUEST_BODY_BYTES. */
		readonly maxUploadBytes: number;
		/**
		 * `APP_ENV` is explicitly local or development: unexpected failures are described in the
		 * response, and the server listens on loopback unless told otherwise.
		 */
		readonly development: boolean;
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
		development: isDevelopmentEnv(source),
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
		namespace: appKeyPrefix(source),
		proxyTrust: proxyTrustFromEnvironment(source),
		loginRateLimit: Object.freeze(resolveLoginRateLimit(source)),
		registerRateLimit: Object.freeze(resolveRegisterRateLimit(source)),
	});
}
