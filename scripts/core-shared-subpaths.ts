/**
 * Public entry groups retained for bootstrap external edges and focused ABI verification.
 * Core builds all entries together; neither group re-exports the package root.
 */
export const CORE_STANDALONE_SUBPATHS = [
	'auth/authOutcome',
	'auth/policy',
	'contracts/authUserDirectory',
	'contracts/token',
	'contracts/container',
	'contracts/serviceTokens',
	'contracts/services',
	'contracts/executionContext',
	'contracts/executionOperations',
	'contracts/executionOwnership',
	'database/acquisitionMetrics',
	'database/errors',
	'errors/http',
	'http/parseMultipartUpload',
	'database/definitions',
	'database/factory',

	'queue/queueConfig',
	'queue/queueHandoff',
	'queue/jobTenantError',
	'queue/job',
	'database/tokens',
	'cache/tokens',
	'config/applicationConfig',
	'config/envSchema',
	'view/tokens',
] as const;

export const CORE_SHARED_SUBPATHS = [
	'auth/authContext',
	'auth/basicAuthGuard',
	'auth/guard',
	'auth/jwtGuard',
	'auth/membershipContext',
	'crypto/fieldEncryptionRotation',
	'database',
	'database/dialect',

	'database/model',
	'database/tableQuery',
	'database/bunSql',
	'database/connection',
	'database/connectionContext',
	'events',
	'events/outbox',
	'http',
	'http/contentSecurityPolicy',
	'http/loginThrottleMiddleware',
	'http/middleware',
	'http/requestMetaContext',
	'http/resources',
	'http/webErrorResponse',
	'lifecycle/gracefulShutdown',
	'metrics/prometheus',
	'notifications',
	'queue/jobRegistry',
	'runtime/appKeyPrefix',
	'scheduler/schedule',
	'security/safeUrl',
	'security/securityEvents',
	'storage/storage',
	'tenant/tenantContext',
	'tenant/tenantMiddleware',
	'tracing/traceContext',
	'view',
] as const;

export type CoreSharedSubpath = (typeof CORE_SHARED_SUBPATHS)[number];

export const CORE_SHARED_SUBPATH_SET = new Set<string>(CORE_SHARED_SUBPATHS);
