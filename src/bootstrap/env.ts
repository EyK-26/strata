import { auditExportEnvSchema } from '#core/audit/exportAuditLogs';
import { intendedUrlEnvSchema } from '#core/auth/intendedUrlCookie';
import { passwordConfirmEnvSchema } from '#core/auth/passwordConfirmCookie';
import { sessionEnvSchema } from '#core/auth/sessionCookie';
import { cacheEnvSchema } from '#core/cache/createCacheStore';
import { composeEnvSchemas, type EnvRule, type EnvSchema } from '#core/config/envSchema';
import { outboxEnvSchema } from '#core/events/outbox/outboxConfig';
import { bodySizeEnvSchema } from '#core/http/bodySizeLimitMiddleware';
import { proxyTrustEnvSchema } from '#core/http/proxyTrust';
import { uploadEnvSchema } from '#core/http/uploads';
import { lifecycleEnvSchema } from '#core/lifecycle/gracefulShutdown';
import { mailEnvSchema } from '#core/mail/mailer';
import { queueEnvSchema } from '#core/queue/queueConfig';
import { frontendModeEnvSchema } from '#core/runtime/frontendMode';
import { tokenExpiryEnvSchema } from '#core/security/tokenExpiry';
import { storageEnvSchema } from '#core/storage/storage';
import { tracingEnvSchema } from '#core/tracing/tracingMiddleware';

import { applicationEnvSchema } from './application/config';
import { enterpriseSessionEnvSchema } from './auth/enterpriseConfig';
import { accountMailEnvSchema } from './auth/mailDispatcher';
import { rateLimitEnvSchema } from './rateLimit';
import { retentionEnvSchema } from './retention';

/**
 * Flags take exactly `true` or `false`; any other value is a mistake. Unset, most are off.
 * `FEATURE_ETAG` is on unless `false`.
 */
const FRAMEWORK_FLAGS = [
	'APP_DEBUG',
	'AUTH_DEV_HEADERS',
	'FEATURE_ETAG',
	'ENTERPRISE_SSO_REQUIRED',
	'FEATURE_SIEM_EXPORT',
	'MAIL_ALLOW_LOG_IN_PRODUCTION',
	'OIDC_ALLOW_PRIVATE',
	'OIDC_TRUST_PROVIDER_EMAIL',
	'OIDC_RP_INITIATED_LOGOUT',
	'SAML_DISABLE_REQUESTED_AUTHN_CONTEXT',
	'SAML_WANT_ASSERTION_SIGNED',
	'SAML_WANT_RESPONSE_SIGNED',
	'WORKSPACE_DEV_HEADERS',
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
	outboxEnvSchema,
	cacheEnvSchema,
	storageEnvSchema,
	mailEnvSchema,
	tracingEnvSchema,
	auditExportEnvSchema,
	lifecycleEnvSchema,
	bodySizeEnvSchema,
	uploadEnvSchema,
	proxyTrustEnvSchema,
	rateLimitEnvSchema,
	tokenExpiryEnvSchema,
	sessionEnvSchema,
	enterpriseSessionEnvSchema,
	passwordConfirmEnvSchema,
	intendedUrlEnvSchema,
	accountMailEnvSchema,
	retentionEnvSchema,
);

export { FRAMEWORK_FLAGS, frameworkEnvSchema };
