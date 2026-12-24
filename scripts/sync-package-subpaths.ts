#!/usr/bin/env bun
/**
 * Writes the package.json exports for @getstrata/core and @getstrata/bootstrap from the subpath lists.
 * The builds (scripts/build-core.ts, scripts/build-bootstrap.ts) render each entry from src themselves.
 * Run: bun scripts/sync-package-subpaths.ts
 */

import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const ROOT = join(import.meta.dir, '..');

const CORE_SUBPATHS = [
	'auth/accountState',
	'auth/accountStateMigration',
	'auth/accessControl',
	'auth/abilityChecker',
	'auth/authContext',
	'auth/authReader',
	'auth/authOutcome',
	'auth/abilityCatalog',
	'auth/emailVerification',
	'auth/guard',
	'auth/jwt',
	'auth/jwtGuard',
	'auth/basicAuthGuard',
	'auth/tokenAbilityChecker',
	'auth/membershipContext',
	'auth/membershipContextMiddleware',
	'auth/membershipService',
	'auth/oauth/oidcProvider',
	'auth/oauth/providers',
	'auth/oauth/samlProvider',
	'auth/oauth/types',
	'auth/saml/samlServiceProvider',
	'auth/password',
	'auth/passwordLogin',
	'auth/pendingMfaCookie',
	'auth/oneTimeToken',
	'auth/intendedUrlCookie',
	'auth/passwordConfirmCookie',
	'auth/policy',
	'auth/scimAuthMiddleware',
	'auth/sessionCookie',
	'auth/sessionGuard',
	'auth/tokenHash',
	'audit/exportAuditLogs',
	'audit/siemFormatter',
	'admin/formatValue',
	'admin/types',
	'cache/tags',
	'cache/tokens',
	'cache/createCacheStore',
	'cache/repository',
	'cache/simpleCache',
	'cache/simpleCacheStore',
	'cache/tenantCacheScope',
	'config/envSchema',
	'config/features',
	'config/applicationConfig',
	'contracts/token',
	'contracts/application',
	'contracts/services',
	'contracts/executionContext',
	'contracts/executionOperations',
	'contracts/executionOwnership',
	'contracts/serviceTokens',
	'contracts/authUserDirectory',
	'contracts/container',
	'contracts/di',
	'contracts/persistence',
	'contracts/membership',
	'crypto/fieldEncryption',
	'crypto/fieldEncryptionRotation',
	'crypto/mfaSecret',
	'database',
	'database/acquisitionMetrics',

	'database/bindings',
	'database/definitions',
	'database/ownedReadOnlyObservation',
	'database/session',
	'database/tokens',
	'database/bunSql',
	'database/connection',
	'database/connectionContext',
	'database/dialect',
	'database/errors',
	'database/factory',
	'database/inflection',
	'database/migrations',
	'database/migrations/types',
	'database/model',
	'database/query',
	'database/relationships',
	'database/tableQuery',
	'database/seeders',
	'database/seeders/types',
	'database/schema',
	'database/table',
	'database/types',
	'database/whereBuilder',
	'errors/http',
	'events',
	'events/broadcast',
	'events/outbox',
	'http',
	'http/authMiddleware',
	'http/authorizeMiddleware',
	'http/bodySizeLimitMiddleware',
	'http/client',
	'http/clientIp',
	'http/cookies',
	'http/contentNegotiation',
	'http/contentSecurityPolicy',
	'http/conditionalResponse',
	'http/corsMiddleware',
	'http/csrfMiddleware',
	'http/csrfProtection',
	'http/csrfToken',
	'http/etag',
	'http/flashSession',
	'http/flashMiddleware',
	'http/formRequest',
	'http/middleware',
	'http/metricsMiddleware',
	'http/loginThrottleMiddleware',
	'http/memoryThrottleMiddleware',
	'http/pagination',
	'http/parseFormBody',
	'http/parseMultipartUpload',
	'http/proxyTrust',
	'http/redisThrottleStore',
	'http/requireAbilityMiddleware',
	'http/requireAuthMiddleware',
	'http/requireGlobalAdminMiddleware',
	'http/requireWebAuthMiddleware',
	'http/requireVerifiedMiddleware',
	'http/requirePasswordConfirmMiddleware',
	'http/resources',
	'http/response',
	'http/route',
	'http/routeMiddleware',
	'http/routeModelBinding',
	'http/safeInternalPath',
	'http/signedUrl',
	'http/statelessAuth',
	'http/scimThrottleMiddleware',
	'http/securityHeadersMiddleware',
	'http/securedRouteModelBinding',
	'http/requestMetaContext',
	'http/webErrorResponse',
	'http/webFormRequest',
	'http/throttleMiddleware',
	'http/uploads',
	'http/validation',
	'jobs/exportAuditLogsJob',
	'jobs/invalidateCacheTagsJob',
	'lifecycle/gracefulShutdown',
	'logging/logger',
	'logging/requestLoggingMiddleware',
	'mail/mailer',
	'mail/markdownMail',
	'mail/markdownMailable',
	'mail/sanitizeMailHtml',
	'media/imageTransform',
	'metrics/prometheus',
	'notifications',
	'openapi/generator',
	'openapi/registeredRoute',
	'openapi/validate',
	'pagination',
	'queue',
	'queue/createAppQueue',

	'queue/failedJobService',
	'queue/jobRegistry',
	'queue/jobRunner',
	'queue/queueConfig',
	'queue/queueHandoff',
	'queue/jobTenantError',
	'queue/job',
	'queue/queueMetrics',
	'queue/queueQuarantine',
	'queue/queueServices',
	'queue/queueWorkerTransport',
	'queue/publicQueue',
	'queue/redisQueue',
	'queue/types',
	'runtime/appEnv',
	'runtime/appKeyPrefix',
	'runtime/application',
	'runtime/frontendMode',
	'scheduler/schedule',
	'scheduler/osCron',
	'security/oauthState',
	'security/publicReads',
	'security/purposeKey',
	'security/recoveryCodes',
	'security/safeFetch',
	'security/safePath',
	'security/safeUrl',
	'security/scimTenantTokens',
	'security/securityEvents',
	'security/stripeWebhook',
	'security/webhookSignature',
	'security/timingSafeCompare',
	'security/tokenExpiry',
	'security/totp',
	'storage/storage',
	'tenant/tenancyConfig',
	'tenant/scopedDatabasePolicy',
	'tenant/publicTenantHost',
	'tenant/resolveTenant',
	'tenant/tenantContext',
	'tenant/tenantDatabaseScope',
	'tenant/databaseTenantContext',
	'tenant/tenantMiddleware',
	'tenant/enableTenantRls',
	'tracing/traceContext',
	'tracing/tracingMiddleware',
	'validation',
	'validation/rules',
	'validation/uploads',
	'view',
	'view/navigation',
	'view/tokens',
] as const;

const BOOTSTRAP_SUBPATHS = [
	'application',
	'auth/accountApiController',
	'auth/accountModels',
	'auth/accountSchema',
	'auth/accountWebController',
	'auth/accountWorkflows',
	'auth/accounts',
	'auth/enterpriseHttp',
	'auth/passkeys',
	'auth/runtimeConfig',
	'databaseCommands',
	'testing',
	'buildModuleRoutes',
	'cache/modelCacheTags',
	'config',
	'contracts',
	'createWebRoutes',
	'discoverModules',
	'discoverListeners',
	'discoverModels',
	'discoverJobs',
	'events',
	'health',
	'integrations/schema',
	'persistenceContracts',
	'persistenceInvocation',
	'databaseReadiness',
	'listeners/invalidateCacheOnModelWrite',
	'membershipService',
	'metricsRoutes',
	'queue/defaultJobs',
	'routePlan',
	'routes',
	'schedule',
	'secretsGuard',
	'viewProvider',
	'web/routing',
	'web/server',
	'web/session',
	'web/slug',
] as const;

function resolveCoreTypesPath(subpath: string): string {
	if (['database/model', 'database/tableQuery'].includes(subpath)) {
		return `./dist/entries/${subpath}.d.ts`;
	}

	const indexModules = new Set([
		'database',
		'database/schema',
		'events',
		'events/outbox',
		'http',
		'notifications',
		'queue',
		'validation',
		'view',
		'pagination',
	]);

	if (indexModules.has(subpath)) {
		return `./dist/core/${subpath}/index.d.ts`;
	}

	if (subpath === 'database/seeders') {
		return './dist/core/database/seeders/runner.d.ts';
	}

	if (subpath === 'database/migrations') {
		return './dist/core/database/migrations/runner.d.ts';
	}

	if (subpath === 'database/migrations/types') {
		return './dist/core/database/migrations/types.d.ts';
	}

	if (subpath === 'database/seeders/types') {
		return './dist/core/database/seeders/types.d.ts';
	}

	return `./dist/core/${subpath}.d.ts`;
}

function resolveBootstrapTypesPath(subpath: string): string {
	return `./dist/bootstrap/${subpath}.d.ts`;
}

type PackageExports = Record<
	string,
	{ types: string; browser?: string; import: string; default: string }
>;

function buildExports(
	packageName: 'core' | 'bootstrap',
	subpaths: readonly string[],
): PackageExports {
	const srcPrefix = packageName === 'core' ? 'core' : 'bootstrap';

	const exports: PackageExports = {
		'.': {
			types: `./dist/${srcPrefix === 'core' ? 'framework/public-api' : 'bootstrap/public-api'}.d.ts`,
			import: './dist/index.js',
			default: './dist/index.js',
		},
	};

	for (const subpath of subpaths) {
		exports[`./${subpath}`] = {
			types:
				packageName === 'core' ? resolveCoreTypesPath(subpath) : resolveBootstrapTypesPath(subpath),
			...(packageName === 'core' && subpath === 'view/navigation'
				? { browser: './dist/browser/navigation.js' }
				: {}),
			import: `./dist/entries/${subpath}.js`,
			default: `./dist/entries/${subpath}.js`,
		};
	}

	return exports;
}

async function updatePackageJson(packageDir: string, exports: PackageExports): Promise<void> {
	const packageJsonPath = join(packageDir, 'package.json');

	const packageJson = JSON.parse(await readFile(packageJsonPath, 'utf8')) as {
		exports: Record<string, unknown>;
		imports?: Record<string, unknown>;
		scripts: Record<string, string>;
	};

	packageJson.exports = exports;

	if (packageDir.endsWith('strata-core')) {
		delete packageJson.imports?.['#strata-test-state'];
		packageJson.scripts.build = 'bun run build:bundle && bun run build:types';
		packageJson.scripts['build:bundle'] = 'bun ../../scripts/build-core.ts';
		packageJson.scripts['build:types'] =
			'tsc -p tsconfig.types.json && bun ../../scripts/rewrite-declaration-specifiers.ts dist';
		for (const script of ['build:internal', 'build:shims', 'build:subpaths']) {
			delete packageJson.scripts[script];
		}

		await writeFile(packageJsonPath, `${JSON.stringify(packageJson, null, 2)}\n`, 'utf8');

		return;
	}

	// One splitting graph gives every bootstrap module one owner across the root and subpaths.
	packageJson.scripts.build = 'rm -rf dist && bun run build:bundle && bun run build:types';
	packageJson.scripts['build:bundle'] = 'bun ../../scripts/build-bootstrap.ts';
	// Declarations compile against the built core declarations, so inferred core types are named
	// through public @getstrata/core subpaths instead of monorepo source paths.
	packageJson.scripts['build:types'] =
		'tsc -p tsconfig.types.json && bun ../../scripts/prune-bootstrap-dist-types.ts && bun ../../scripts/rewrite-declaration-specifiers.ts dist';
	for (const script of ['build:internal', 'build:shims', 'build:subpaths']) {
		delete packageJson.scripts[script];
	}

	packageJson.imports = {
		...packageJson.imports,
		'#strata-http-kernel': {
			types: './dist/bootstrap/httpKernel.d.ts',
			default: './dist/internal/httpKernel.js',
		},
		'#strata-job-discovery': {
			types: './dist/bootstrap/jobDiscoveryState.d.ts',
			default: './dist/internal/jobDiscoveryState.js',
		},
		'#strata-http-route': {
			types: './dist/bootstrap/ownedHttpRoute.d.ts',
			default: './dist/internal/ownedHttpRoute.js',
		},
	};

	await writeFile(packageJsonPath, `${JSON.stringify(packageJson, null, 2)}\n`, 'utf8');
}

/** Generated files must already satisfy the repository formatter, so syncing never leaves style noise. */
function formatGeneratedFiles(paths: readonly string[]): void {
	const result = Bun.spawnSync(['bun', 'fmt', ...paths], {
		cwd: ROOT,
		stderr: 'pipe',
		stdout: 'ignore',
	});

	if (!result.success) {
		throw new Error(`Formatting generated subpath files failed:\n${result.stderr.toString()}`);
	}
}

async function main(): Promise<void> {
	const corePackageDir = join(ROOT, 'packages/strata-core');

	const bootstrapPackageDir = join(ROOT, 'packages/strata-bootstrap');

	await updatePackageJson(corePackageDir, buildExports('core', CORE_SUBPATHS));
	await updatePackageJson(bootstrapPackageDir, buildExports('bootstrap', BOOTSTRAP_SUBPATHS));

	formatGeneratedFiles([
		join(corePackageDir, 'package.json'),
		join(bootstrapPackageDir, 'package.json'),
	]);

	console.log(
		`Synced ${CORE_SUBPATHS.length} @getstrata/core subpaths and ${BOOTSTRAP_SUBPATHS.length} bootstrap subpaths.`,
	);
}

await main();
