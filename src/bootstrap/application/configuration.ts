import { resolve } from 'node:path';

import { resolveAuditExportConfig } from '#core/audit/exportAuditLogs';
import { intendedUrlCookieOptionsFromEnvironment } from '#core/auth/intendedUrlCookie';
import { displayableValue, type EnvSchema, validateEnv } from '#core/config/envSchema';
import { cookieJarOptionsFromEnvironment } from '#core/http/cookieJar';
import { flashSessionOptionsFromEnvironment } from '#core/http/flashSession';
import { resolveQueueConfig, resolveQueueRuntimeConfig } from '#core/queue/queueConfig';
import { isProductionEnv } from '#core/runtime/appEnv';
import { isViewsMode, parseFrontendMode } from '#core/runtime/frontendMode';
import { resolveStorageConfig } from '#core/storage/storage';
import { resolveTracingEndpoint } from '#core/tracing/tracingMiddleware';

import type { AccountCapabilityFlags } from '../auth/accounts';
import { cacheStoreOptionsFromEnvironment } from '../cacheStoreOptions';
import { resolveHttpResponsePolicy } from '../httpResponsePolicy';
import { resolveOperationsDatabase } from '../operationsDatabase';
import { assertRuntimeConnection, suppliedEnvironment } from '../resolvedDatabase';
import { assertProductionSecrets } from '../secretsGuard';
import { assertResolvedTestDatabase, selectedTestDatabase } from '../testDatabase';

import type { AppDefinition, ApplicationAuthServices, BootstrapOptions } from './compose';
import { loadApplicationConfig } from './config';
import { validateApplicationDriverSettings } from './drivers';

export function resolveBootEnvironment(
	definition: Pick<AppDefinition<ApplicationAuthServices>, 'name' | 'tenancy' | 'frontend'>,
	environment: NonNullable<BootstrapOptions['environment']>,
) {
	const supplied = suppliedEnvironment(environment);

	// The definition chooses these; the framework reads them from the snapshot. Its name is
	// only the default of the application's.
	const env: Readonly<Record<string, string | undefined>> = Object.freeze({
		...(definition.name ? { APP_NAME: definition.name, APP_KEY_PREFIX: definition.name } : {}),
		...supplied,
		FRONTEND_MODE: definition.frontend,
		TENANCY_DRIVER: definition.tenancy,
	});

	return { env, supplied, production: isProductionEnv(env) };
}

/** The variables each selected capability cannot work without; any one of a group satisfies it. */
const CAPABILITY_SETTINGS = [
	{ capability: 'github', groups: [['GITHUB_CLIENT_ID'], ['GITHUB_CLIENT_SECRET']] },
	{ capability: 'oidc', groups: [['OIDC_ISSUER'], ['OIDC_CLIENT_ID'], ['OIDC_CLIENT_SECRET']] },
	{
		capability: 'saml',
		groups: [
			['SAML_IDP_SSO_URL'],
			['SAML_IDP_CERT'],
			['SAML_SP_ENTITY_ID'],
			['SAML_ACS_URL'],
			['SAML_IDP_ISSUER'],
		],
	},
	{ capability: 'scim', groups: [['SCIM_TENANT_TOKENS', 'SCIM_BEARER_TOKEN']] },
] as const;

type DefinedCapabilities = AppDefinition<ApplicationAuthServices>['auth']['capabilities'];

/** The optional peer each of these capabilities loads at its first request. */
const CAPABILITY_PACKAGES = [
	{ capability: 'passkeys', name: '@simplewebauthn/server' },
	{ capability: 'saml', name: '@node-saml/node-saml' },
] as const;

/** Resolved the way the framework's own import of it resolves, without loading it. */
function installed(name: string): boolean {
	try {
		Bun.resolveSync(name, import.meta.dir);

		return true;
	} catch {
		return false;
	}
}

export function selectedCapabilities(
	env: Readonly<Record<string, string | undefined>>,
	capabilities: DefinedCapabilities,
): AccountCapabilityFlags | undefined {
	return typeof capabilities === 'function' ? capabilities(env) : capabilities;
}

/**
 * Everything a selected capability lacks: settings and packages, in one message. A boot that
 * serves HTTP and `checkEnvironment` refuse with it; command and worker boots run without.
 */
export function unmetCapabilities(
	env: Readonly<Record<string, string | undefined>>,
	defined: DefinedCapabilities,
): string | undefined {
	const capabilities = selectedCapabilities(env, defined);

	// A workspace map carries the single sign-on settings and is validated where it is read.
	const mapped = Boolean(env.ENTERPRISE_SSO_WORKSPACES?.trim());

	const missing = CAPABILITY_SETTINGS.filter(
		({ capability }) =>
			capabilities?.[capability] === true &&
			!(mapped && (capability === 'oidc' || capability === 'saml')),
	).flatMap(({ capability, groups }) => {
		const absent = groups
			.filter((names) => names.every((name) => !env[name]?.trim()))
			.map((names) => names.join(' or '));

		return absent.length > 0 ? [`  - ${capability}: set ${absent.join(', ')}`] : [];
	});

	const absent = CAPABILITY_PACKAGES.filter(
		({ capability, name }) => capabilities?.[capability] === true && !installed(name),
	).map(({ capability, name }) => `  - ${capability}: run bun add ${name}`);

	const problems = [
		...(missing.length
			? [
					`Capabilities selected in the auth configuration are missing settings:\n${missing.join('\n')}`,
				]
			: []),
		...(absent.length
			? [
					`Capabilities selected in the auth configuration need packages that are not installed:\n${absent.join('\n')}`,
				]
			: []),
	];

	return problems.length ? problems.join('\n') : undefined;
}

export function resolveBootConfiguration<A extends ApplicationAuthServices>(
	definition: Pick<
		AppDefinition<A>,
		| 'root'
		| 'http'
		| 'auth'
		| 'tenancy'
		| 'frontend'
		| 'mail'
		| 'storage'
		| 'tenantScopedCache'
		| 'billing'
		| 'webhooks'
	> & { readonly database: NonNullable<AppDefinition<A>['database']>; readonly signIn?: false },
	environment: ReturnType<typeof resolveBootEnvironment>,
	schema: EnvSchema,
	/** Whether this boot serves HTTP, so a selected provider must be configured. */
	servesHttp: boolean,
) {
	const { env, supplied, production } = environment;

	// Validate the full typed environment before interpreting its production settings.
	const validated = validateEnv(schema, env);

	if (production) {
		assertProductionSecrets(env, {
			declaredSecrets: Object.fromEntries(
				Object.entries(validated).filter(([name]) => schema[name]?.secret),
			),
			csrf: definition.auth.session !== false || env.FRONTEND_MODE === 'react',
			signedUrls: definition.auth.signedUrls,
			accounts: selectedCapabilities(env, definition.auth.capabilities),
			providerSettings: servesHttp ? 'required' : 'deferred',
			billing: Boolean(definition.billing),
			webhooks: definition.webhooks === true,
			customMail: definition.mail !== undefined,
			customStorage: definition.storage !== undefined,
			auth: definition.signIn !== false,
			requireOperations: true,
		});
	}

	const frontendMode = parseFrontendMode(env.FRONTEND_MODE);

	if (supplied.TENANCY_DRIVER && supplied.TENANCY_DRIVER !== definition.tenancy) {
		const shown = displayableValue(supplied.TENANCY_DRIVER);

		throw new TypeError(
			`TENANCY_DRIVER${shown === undefined ? '' : `=${JSON.stringify(shown)}`} does not match the application's schema tenancy "${definition.tenancy}".`,
		);
	}

	if (supplied.FRONTEND_MODE && supplied.FRONTEND_MODE !== definition.frontend) {
		const shown = displayableValue(supplied.FRONTEND_MODE);

		throw new TypeError(
			`FRONTEND_MODE${shown === undefined ? '' : `=${JSON.stringify(shown)}`} does not match the application's frontend "${definition.frontend}".`,
		);
	}

	// Every deterministic setting is resolved here, before provisioning or migrations, and the
	// services, routes and HTTP transport are built from these values rather than re-reading.
	const serviceConfig = resolveApplicationServiceConfig(
		env,
		definition.root,
		definition.tenantScopedCache,
	);

	const queueRuntime = serviceConfig.runtime;

	const retryPolicy = serviceConfig.retryPolicy;

	const responsePolicy = resolveHttpResponsePolicy(env);

	const intendedUrl = intendedUrlCookieOptionsFromEnvironment(env);

	const flash = isViewsMode(frontendMode) ? flashSessionOptionsFromEnvironment(env) : undefined;

	// Exporters are created when the application starts; their endpoints are checked now.
	resolveTracingEndpoint(env);
	resolveAuditExportConfig(env);

	const config = loadApplicationConfig(env);

	const dbOptions = definition.database(env);

	const testUrl = selectedTestDatabase(env);

	if (testUrl) {
		assertResolvedTestDatabase(testUrl, dbOptions.url, env);
	}

	assertRuntimeConnection(env, dbOptions);

	const privileged = resolveOperationsDatabase(env, dbOptions, definition.tenancy);

	validateApplicationDriverSettings(env, definition);

	return {
		dbOptions,
		privileged,
		production,
		env,
		frontendMode,
		serviceConfig,
		queueRuntime,
		retryPolicy,
		responsePolicy,
		intendedUrl,
		flash,
		cookies: cookieJarOptionsFromEnvironment(env),
		config,
	};
}

/** The settings the application services are built from, resolved once per boot. */
export type ApplicationServiceConfig = Readonly<{
	retryPolicy: ReturnType<typeof resolveQueueConfig>;
	runtime: ReturnType<typeof resolveQueueRuntimeConfig>;
	storageConfig: ReturnType<typeof resolveStorageConfig>;
	cacheOptions: ReturnType<typeof cacheStoreOptionsFromEnvironment>;
	redisUrl: string | undefined;
}>;

/**
 * Resolves every deterministic service setting, so an invalid or incomplete one fails before
 * the application provisions or migrates anything. The services are then built from this.
 */
export function resolveApplicationServiceConfig(
	env: Readonly<Record<string, string | undefined>>,
	root: string,
	tenantScopedCache?: boolean,
): ApplicationServiceConfig {
	const retryPolicy = resolveQueueConfig(env);

	if (retryPolicy.driver === 'redis' && !env.REDIS_URL) {
		throw new Error('QUEUE_DRIVER="redis" requires REDIS_URL to be set.');
	}

	const storagePath = env.STORAGE_PATH ?? 'storage';

	return Object.freeze({
		retryPolicy,
		runtime: resolveQueueRuntimeConfig(env),
		storageConfig: resolveStorageConfig({
			...env,
			STORAGE_PATH: storagePath.trim() ? resolve(root, storagePath) : storagePath,
		}),
		cacheOptions: cacheStoreOptionsFromEnvironment(env, {
			tenantScoped: tenantScopedCache,
		}),
		redisUrl: env.REDIS_URL,
	});
}
