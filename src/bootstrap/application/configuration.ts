import { assertProductionSecrets } from '@getstrata/bootstrap/secretsGuard';
import { resolveAuditExportConfig } from '@getstrata/core/audit/exportAuditLogs';
import { intendedUrlCookieOptionsFromEnvironment } from '@getstrata/core/auth/intendedUrlCookie';
import { displayableValue, type EnvSchema, validateEnv } from '@getstrata/core/config/envSchema';
import { flashSessionOptionsFromEnvironment } from '@getstrata/core/http/flashSession';
import { isViewsMode, parseFrontendMode } from '@getstrata/core/runtime/frontendMode';
import { resolveTracingEndpoint } from '@getstrata/core/tracing/tracingMiddleware';

import type { AppDefinition, ApplicationAuthServices, BootstrapOptions } from '../application';
import type { AccountCapabilityFlags } from '../auth/accounts';
import { resolveHttpResponsePolicy } from '../httpResponsePolicy';
import { resolveOperationsDatabase } from '../operationsDatabase';
import { assertRuntimeConnection, resolveDatabaseEnvironment } from '../resolvedDatabase';
import {
	assertResolvedTestDatabase,
	assertSeparateTestRedis,
	selectedTestDatabase,
} from '../testDatabase';

import { loadApplicationConfig } from './config';
import { validateApplicationDriverSettings } from './drivers';
import { resolveApplicationServiceConfig } from './services';

/**
 * A production tenancy app without its own public tenancy serves guests tenant 1 on the APP_URL
 * host only, so a guest page on any other host answers 403. Say so once per boot or check.
 */
function warnDefaultPublicTenancy(
	definition: Pick<
		AppDefinition<ApplicationAuthServices>,
		'tenancy' | 'publicTenancy' | 'createPublicTenancy'
	>,
	env: Readonly<Record<string, string | undefined>>,
): void {
	if (definition.tenancy !== 'rls' || definition.publicTenancy || definition.createPublicTenancy) {
		return;
	}

	console.warn(
		`[production] Tenancy is on and defineApp has no publicTenancy: guests get tenant 1 on the APP_URL host (${new URL(env.APP_URL?.trim() ?? '').hostname}) only, and guest requests for any other host answer 403. Pass publicTenancy or createPublicTenancy to defineApp to map hostnames to tenants.`,
	);
}

export function resolveBootEnvironment(
	definition: Pick<AppDefinition<ApplicationAuthServices>, 'defaults' | 'tenancy' | 'frontend'>,
	environment: NonNullable<BootstrapOptions['environment']>,
) {
	const { defaults, supplied, production } = resolveDatabaseEnvironment(
		environment,
		definition.defaults ?? {},
	);

	if (selectedTestDatabase(supplied)) {
		delete defaults.REDIS_URL;
	}

	// Trimming only decides whether the default is blank; a padded one is validated as written.
	const frontend =
		supplied.FRONTEND_MODE ??
		(defaults.FRONTEND_MODE?.trim() ? defaults.FRONTEND_MODE : definition.frontend);

	const env: Readonly<Record<string, string | undefined>> = Object.freeze({
		...defaults,
		...supplied,
		FRONTEND_MODE: frontend,
		TENANCY_DRIVER: definition.tenancy,
	});

	return { env, supplied, production };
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
		| 'publicTenancy'
		| 'createPublicTenancy'
		| 'mail'
		| 'database'
		| 'defaults'
		| 'tenantScopedCache'
		| 'billing'
		| 'webhooks'
	>,
	environment: ReturnType<typeof resolveBootEnvironment>,
	schema: EnvSchema,
	/** Whether this boot serves HTTP, so a selected provider must be configured. */
	servesHttp: boolean,
) {
	const { env, supplied, production } = environment;

	// Validate the full typed environment before interpreting its production settings.
	const validated = validateEnv(schema, env);

	if (production) {
		if (definition.http?.inspector) {
			throw new Error('Local inspection is disabled in production.');
		}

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
			requireOperations: true,
		});
		warnDefaultPublicTenancy(definition, env);
	}

	const frontendMode = parseFrontendMode(env.FRONTEND_MODE);

	if (supplied.TENANCY_DRIVER && supplied.TENANCY_DRIVER !== definition.tenancy) {
		const shown = displayableValue(supplied.TENANCY_DRIVER);

		throw new TypeError(
			`TENANCY_DRIVER${shown === undefined ? '' : `=${JSON.stringify(shown)}`} does not match the application's schema tenancy "${definition.tenancy}".`,
		);
	}

	// Every deterministic setting is resolved here, before provisioning or migrations, and the
	// services, routes and HTTP transport are built from these values rather than re-reading.
	const serviceConfig = resolveApplicationServiceConfig(env, definition.root, {
		tenantScopedCache: definition.tenantScopedCache,
	});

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
		assertResolvedTestDatabase(testUrl, dbOptions.url, definition.defaults ?? {}, env);

		if (env.REDIS_URL) {
			assertSeparateTestRedis(env.REDIS_URL, definition.defaults?.REDIS_URL);
		}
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
		config,
	};
}
