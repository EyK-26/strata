import { defineEnvSchema, resolveEnv } from '@getstrata/core/config/envSchema';
import { lifecycleEnvSchema } from '@getstrata/core/lifecycle/gracefulShutdown';
import { effectiveAppEnv, isProductionEnv } from '@getstrata/core/runtime/appEnv';
import {
	normalizeTenantHostname,
	type PublicTenancyOptions,
} from '@getstrata/core/tenant/publicTenantHost';

import { loggingEnvSchema } from './logging';

/** The typed application variables the framework reads, with the defaults it applies. */
export const applicationEnvSchema = defineEnvSchema({
	...loggingEnvSchema,
	PORT: { integer: true, minimum: 0, maximum: 65535, default: '3000' },
});

export interface ApplicationConfig {
	readonly port: number;
	readonly logLevel: 'debug' | 'info' | 'warn' | 'error';
	readonly hostname?: string;
	readonly appUrl: string;
	readonly environment?: string;
	readonly production?: boolean;
	readonly appKeyPrefix?: string;
	readonly databaseUrl: string;
	/** How long a graceful shutdown may take, from this boot's environment. */
	readonly shutdownTimeoutMs: number;
	readonly postCommitTimeoutMs?: number;
	/** The `strata start` or `strata dev` process that supervises this server, if any. */
	readonly supervisorPid?: number;
	/** The port `strata dev` listens on in front of this server, which is the one to name. */
	readonly devPort?: number;
}

export function snapshotPublicTenancy(
	options?: PublicTenancyOptions,
): PublicTenancyOptions | undefined {
	return options
		? Object.freeze({
				resolveTenantId: options.resolveTenantId.bind(options),
			})
		: undefined;
}

export function resolveApplicationPublicTenancy(
	appUrl: string,
	production: boolean,
	configured?: PublicTenancyOptions,
): PublicTenancyOptions | undefined {
	if (!production) {
		return configured;
	}

	const hostname = normalizeTenantHostname(new URL(appUrl).host);

	return (
		configured ??
		Object.freeze({
			resolveTenantId: async (host: string) => (host === hostname ? 1 : null),
		})
	);
}

export function loadApplicationConfig(
	env: Readonly<Record<string, string | undefined>>,
): ApplicationConfig {
	const values = resolveEnv(
		{ DATABASE_URL: { required: true }, ...applicationEnvSchema },
		{ ...env, DATABASE_URL: env.APP_DATABASE_URL?.trim() || env.DATABASE_URL },
	);

	const appUrl = env.APP_URL?.trim() || 'http://localhost:3000';

	const url = URL.parse(appUrl);

	if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
		throw new TypeError('APP_URL must be an HTTP(S) URL without credentials.');
	}

	const lifecycle = resolveEnv(lifecycleEnvSchema, env);

	return Object.freeze({
		port: values.PORT,
		logLevel: values.LOG_LEVEL,
		hostname: env.HOST?.trim() || undefined,
		appUrl,
		environment: effectiveAppEnv(env),
		production: isProductionEnv(env),
		appKeyPrefix: env.APP_KEY_PREFIX?.trim() || undefined,
		databaseUrl: values.DATABASE_URL,
		shutdownTimeoutMs: lifecycle.SHUTDOWN_TIMEOUT_MS,
		postCommitTimeoutMs: lifecycle.POST_COMMIT_TIMEOUT_MS,
		...(lifecycle.STRATA_SUPERVISOR_PID === undefined
			? {}
			: { supervisorPid: lifecycle.STRATA_SUPERVISOR_PID }),
		...(Number(env.STRATA_DEV_PORT) ? { devPort: Number(env.STRATA_DEV_PORT) } : {}),
	});
}
