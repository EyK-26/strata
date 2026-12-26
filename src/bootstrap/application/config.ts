import { isIP } from 'node:net';

import { defineEnvSchema, resolveEnv } from '#core/config/envSchema';
import { lifecycleEnvSchema } from '#core/lifecycle/gracefulShutdown';
import { effectiveAppEnv, isProductionEnv } from '#core/runtime/appEnv';
import { normalizeTenantHostname, type PublicTenancyOptions } from '#core/tenant/publicTenantHost';

import { isWorkspaceSlug } from '../workspaceCommands';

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
		? Object.freeze({ resolveTenantId: options.resolveTenantId.bind(options) })
		: undefined;
}

/** The workspaces served on subdomains, over the hosts the application maps itself. */
function subdomainTenancy(
	appUrl: string,
	workspaceBySlug: (slug: string) => Promise<number | null>,
	configured: PublicTenancyOptions | undefined,
): PublicTenancyOptions {
	const domain = normalizeTenantHostname(new URL(appUrl).host);

	if (isIP(domain.replace(/^\[|\]$/g, ''))) {
		throw new TypeError(
			'tenants.subdomains needs a domain name in APP_URL, such as http://localhost:3000.',
		);
	}

	return Object.freeze({
		subdomains: true,
		async resolveTenantId(host: string) {
			const mapped = configured ? await configured.resolveTenantId(host) : null;

			if (mapped !== null) {
				return mapped;
			}

			if (host === domain) {
				return 1;
			}

			const label = host.endsWith(`.${domain}`) ? host.slice(0, -domain.length - 1) : '';

			return isWorkspaceSlug(label) ? workspaceBySlug(label) : null;
		},
	});
}

export function resolveApplicationPublicTenancy(
	appUrl: string,
	production: boolean,
	configured?: PublicTenancyOptions,
	workspaceBySlug?: (slug: string) => Promise<number | null>,
): PublicTenancyOptions | undefined {
	if (workspaceBySlug) {
		return subdomainTenancy(appUrl, workspaceBySlug, configured);
	}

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
