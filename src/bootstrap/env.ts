import { auditExportEnvSchema } from '@getstrata/core/audit/exportAuditLogs';
import { intendedUrlEnvSchema } from '@getstrata/core/auth/intendedUrlCookie';
import { jwtEnvSchema } from '@getstrata/core/auth/jwt';
import { passwordConfirmEnvSchema } from '@getstrata/core/auth/passwordConfirmCookie';
import { sessionEnvSchema } from '@getstrata/core/auth/sessionCookie';
import { cacheEnvSchema } from '@getstrata/core/cache/createCacheStore';
import { composeEnvSchemas, type EnvRule, type EnvSchema } from '@getstrata/core/config/envSchema';
import { bodySizeEnvSchema } from '@getstrata/core/http/bodySizeLimitMiddleware';
import { proxyTrustEnvSchema } from '@getstrata/core/http/proxyTrust';
import { uploadEnvSchema } from '@getstrata/core/http/uploads';
import { lifecycleEnvSchema } from '@getstrata/core/lifecycle/gracefulShutdown';
import { mailEnvSchema } from '@getstrata/core/mail/mailer';
import { queueEnvSchema } from '@getstrata/core/queue/queueConfig';
import { frontendModeEnvSchema } from '@getstrata/core/runtime/frontendMode';
import { schedulerEnvSchema } from '@getstrata/core/scheduler/schedule';
import { tokenExpiryEnvSchema } from '@getstrata/core/security/tokenExpiry';
import { storageEnvSchema } from '@getstrata/core/storage/storage';
import { tracingEnvSchema } from '@getstrata/core/tracing/tracingMiddleware';

import { applicationEnvSchema } from './application/config';
import { passwordResetEnvSchema } from './auth/accountWorkflows';
import {
	CACHE_MAX_ENTRIES_CONFIG_KEY,
	CACHE_TTL_MS_CONFIG_KEY,
	DATABASE_URL_CONFIG_KEY,
} from './config';
import { rateLimitEnvSchema } from './rateLimit';

/**
 * Flags take exactly `true` or `false`; any other value is a mistake. Unset, most are off.
 * `FEATURE_EMAIL_VERIFICATION`, `FEATURE_MFA` and `FEATURE_ETAG` are on unless `false`.
 */
const FRAMEWORK_FLAGS = [
	'APP_DEBUG',
	'AUTH_DEV_HEADERS',
	'FEATURE_API_TOKENS',
	'FEATURE_BILLING',
	'FEATURE_EMAIL_VERIFICATION',
	'FEATURE_ETAG',
	'FEATURE_FIELD_ENCRYPTION',
	'FEATURE_MFA',
	'FEATURE_OAUTH',
	'FEATURE_PUBLIC_READS',
	'FEATURE_REGISTRATION',
	'FEATURE_SAML',
	'FEATURE_SCIM',
	'FEATURE_SIEM_EXPORT',
	'MAIL_ALLOW_LOG_IN_PRODUCTION',
	'OIDC_ALLOW_PRIVATE',
	'SAML_DISABLE_REQUESTED_AUTHN_CONTEXT',
	'SAML_WANT_RESPONSE_SIGNED',
	'TENANT_DEV_HEADERS',
	'WEBHOOK_ALLOW_PRIVATE',
] as const;

const flagRules: Record<string, EnvRule> = Object.fromEntries(
	FRAMEWORK_FLAGS.map((name) => [name, { boolean: true }]),
);

/**
 * Every typed variable the framework reads: enums, integers and flags. Each subsystem owns
 * its rules and reads through them; this composition only lets boot report every invalid
 * value at once, before secrets checks, migrations or connections. Free-form values (URLs,
 * secrets, names) are checked by their own readers.
 */
const frameworkEnvSchema: Readonly<EnvSchema> = composeEnvSchemas(
	applicationEnvSchema,
	frontendModeEnvSchema,
	flagRules,
	queueEnvSchema,
	cacheEnvSchema,
	storageEnvSchema,
	mailEnvSchema,
	tracingEnvSchema,
	schedulerEnvSchema,
	auditExportEnvSchema,
	lifecycleEnvSchema,
	bodySizeEnvSchema,
	uploadEnvSchema,
	proxyTrustEnvSchema,
	rateLimitEnvSchema,
	jwtEnvSchema,
	tokenExpiryEnvSchema,
	sessionEnvSchema,
	passwordConfirmEnvSchema,
	intendedUrlEnvSchema,
	passwordResetEnvSchema,
);

const appConfigKeys = {
	databaseUrl: DATABASE_URL_CONFIG_KEY,
	port: 'app.port',
	cacheTtlMs: CACHE_TTL_MS_CONFIG_KEY,
	cacheMaxEntries: CACHE_MAX_ENTRIES_CONFIG_KEY,
} as const;

export { appConfigKeys, FRAMEWORK_FLAGS, frameworkEnvSchema };
