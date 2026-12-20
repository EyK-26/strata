import { createHash } from 'node:crypto';

import { postgresOperationsRoleSql } from '@getstrata/bootstrap/databaseCommands';
import { postgresAppRoleSql } from '@getstrata/core/tenant/enableTenantRls';

import {
	appDatabaseName,
	defaultDatabaseUrl,
	defaultMigrationDatabaseUrl,
	defaultOperationsDatabaseUrl,
	GENERATED_POSTGRES_APP_PASSWORD,
	GENERATED_POSTGRES_APP_ROLE,
	GENERATED_POSTGRES_OPERATIONS_PASSWORD,
	operationsRoleName,
} from './databaseDefaults.ts';
import type { StarterFeaturePlan } from './featurePlan.ts';
import { starterRuntimeGrants } from './renderRuntimeGrants.ts';

function postgresAppRoleEnvNotes(plan: StarterFeaturePlan): string[] {
	return [
		`# Runtime DATABASE_URL is ${GENERATED_POSTGRES_APP_ROLE} (NOSUPERUSER NOBYPASSRLS).`,
		'# MIGRATION_DATABASE_URL belongs to the explicit migration/provisioning process, never HTTP/workers.',
		'# db/ensure-postgres-app-role.sql is repeatable on an existing volume, not only docker-entrypoint-initdb.d.',
		plan.decisions.rls
			? '# RLS is selected in src/config/app.ts; production inspects pg_roles (rolsuper / rolbypassrls).'
			: '# This app has no tenancy; runtime traffic still requires the restricted PostgreSQL role.',
	];
}

/** App names start with a letter. Reserve a separate namespace and hash before trimming. */
function testDatabaseUrl(url: string): string {
	const target = new URL(url);

	const name = decodeURIComponent(target.pathname.slice(1));

	const prefix = name
		.toLowerCase()
		.replace(/[^a-z0-9_]/g, '_')
		.slice(0, 37);

	const suffix = createHash('sha256').update(name).digest('hex').slice(0, 12);

	target.pathname = `/_strata_${prefix}_${suffix}_test`;

	return target.href;
}

function renderPostgresAppRoleInitSql(projectName: string, plan?: StarterFeaturePlan): string {
	const operations = plan?.decisions.rls
		? postgresOperationsRoleSql({
				database: appDatabaseName(projectName),
				role: operationsRoleName(projectName),
				password: GENERATED_POSTGRES_OPERATIONS_PASSWORD,
			})
		: '';

	return `BEGIN;
${postgresAppRoleSql({
	database: appDatabaseName(projectName),
	role: GENERATED_POSTGRES_APP_ROLE,
	rls: plan?.decisions.rls,
	runtimeGrants: plan?.decisions.rls ? starterRuntimeGrants(plan) : undefined,
	password: GENERATED_POSTGRES_APP_PASSWORD,
})}${operations}COMMIT;
`;
}

function renderEnvExample(projectName: string, plan: StarterFeaturePlan): string {
	const { layers, decisions } = plan;

	const lines = [
		`APP_NAME=${projectName}`,
		`APP_KEY_PREFIX=${projectName}`,
		'APP_ENV=local',
		'PORT=3000',
		'APP_URL=http://localhost:3000',
		'# HTTP request bodies default to 1 MiB; upload routes can set a separate total body limit.',
		'# MAX_REQUEST_BODY_BYTES=1048576',
		'# MAX_UPLOAD_BYTES=5242880',
		'# RATE_LIMIT_PER_MINUTE=120',
		'# LOGIN_RATE_LIMIT_PER_WINDOW=',
		'# LOGIN_RATE_LIMIT_WINDOW_SECONDS=',
		'# REGISTER_RATE_LIMIT_PER_WINDOW=',
		'# REGISTER_RATE_LIMIT_WINDOW_SECONDS=',
		'# Production accepts form origins from APP_URL behind TLS offload. Set this to also',
		'# require the Host to match one public origin (forms on other hosts are then refused).',
		'# CSRF_TARGET_ORIGIN=',
		`DATABASE_URL=${defaultDatabaseUrl(projectName)}`,
		'# APP_DATABASE_URL= (optional separate runtime database URL)',
		...postgresAppRoleEnvNotes(plan),
		`MIGRATION_DATABASE_URL=${defaultMigrationDatabaseUrl(projectName)}`,
		...(decisions.rls
			? [
					'# Dedicated RLS operations login; production credentials are managed externally.',
					`OPERATIONS_DATABASE_URL=${defaultOperationsDatabaseUrl(projectName)}`,
				]
			: []),
		'# bun test uses its own database; `bun run db:migrate:test` creates and migrates it.',
		`TEST_DATABASE_URL=${testDatabaseUrl(defaultDatabaseUrl(projectName))}`,
		`TEST_MIGRATION_DATABASE_URL=${testDatabaseUrl(defaultMigrationDatabaseUrl(projectName))}`,
		...(decisions.rls
			? [
					`TEST_OPERATIONS_DATABASE_URL=${testDatabaseUrl(defaultOperationsDatabaseUrl(projectName))}`,
				]
			: []),
		`FRONTEND_MODE=${layers.frontend}`,
		`CACHE_DRIVER=${layers.cache}`,
		`QUEUE_DRIVER=${layers.queue}`,
		`MAIL_DRIVER=${layers.mail}`,
		'AUTH_DEV_HEADERS=false',
		'FEATURE_PUBLIC_READS=false',
		'# kernel.route(handler, { auth: "public-read" }) defaults to requiring login.',
		'TENANT_DEV_HEADERS=false',
		'TOKEN_HASH_PEPPER=dev-token-pepper-change-me-please-32ch',
		'# Features chosen at generation are defaults in src/config/app.ts; FEATURE_* here overrides.',
	];

	if (decisions.bearerApi) {
		lines.push('# HTTP Basic is opt-in and requires HTTPS.', 'AUTH_BASIC_ENABLED=false');
	}

	if (decisions.saml) {
		lines.push(
			'FEATURE_SAML=false',
			'SAML_IDP_SSO_URL=',
			'SAML_IDP_CERT=',
			'SAML_SP_ENTITY_ID=',
			'SAML_ACS_URL=',
			'SAML_IDP_ISSUER=',
			'# SAML_WANT_ASSERTION_SIGNED=true',
			'# SAML_WANT_RESPONSE_SIGNED=true',
			'# SAML_DISABLE_REQUESTED_AUTHN_CONTEXT=false',
			'# SAML_SUBJECT_ATTRIBUTE=',
			'# SAML_EMAIL_ATTRIBUTE=',
			'# SAML_SP_PRIVATE_KEY=',
			'# SAML_SP_CERT=',
		);
	}

	if (decisions.github) {
		lines.push(
			'GITHUB_CLIENT_ID=',
			'GITHUB_CLIENT_SECRET=',
			'GITHUB_REDIRECT_URI=http://localhost:3000/auth/github/callback',
		);
	}

	if (decisions.oidc) {
		lines.push(
			'# The browser uses an encrypted PKCE cookie named __Host-oidc_pkce in production.',
			'OIDC_ISSUER=http://127.0.0.1:8080',
			'OIDC_CLIENT_ID=',
			'OIDC_CLIENT_SECRET=',
			'OIDC_REDIRECT_URI=http://localhost:3000/auth/oidc/callback',
			'# OIDC_ID_TOKEN_ALGORITHM=RS256',
			'# OIDC_TOKEN_AUTH_METHOD=client_secret_post',
			'# OIDC_EMAIL_CLAIM=email',
			'# OIDC_EMAIL_VERIFIED_CLAIM=email_verified',
			'# OIDC_TRUST_PROVIDER_EMAIL=false',
			'# OIDC_RP_INITIATED_LOGOUT=false',
			'# For a private development IdP: OIDC_ALLOW_PRIVATE=true',
		);
	}

	if (decisions.oidc || decisions.saml) {
		lines.push(
			'ENTERPRISE_SSO_WORKSPACE_ID=1',
			'# ENTERPRISE_SSO_REQUIRED=false',
			'# ENTERPRISE_SSO_SESSION_MAX_AGE_SECONDS=3600',
			'# ENTERPRISE_SSO_SESSION_REVISION=1',
			'# ENTERPRISE_SSO_WORKSPACES is an alternative JSON configuration keyed by workspace id.',
		);
	}

	if (decisions.github || decisions.oidc || decisions.saml) {
		lines.push('OAUTH_STATE_SECRET=dev-oauth-state-secret-change-me-please-32');
	}

	if (layers.extras.billing) {
		lines.push('STRIPE_WEBHOOK_SECRET=whsec_change-me');
	}

	if (layers.extras.webhooks) {
		lines.push('# Local webhook receivers: WEBHOOK_ALLOW_PRIVATE=true');
	}

	if (decisions.redis) {
		lines.push(
			'REDIS_PASSWORD=dev-redis-change-me',
			'REDIS_URL=redis://:dev-redis-change-me@127.0.0.1:6379',
		);
	}

	if (decisions.sessionSecret) {
		lines.push('SESSION_SECRET=dev-session-secret-change-me-please-32ch');
	}

	if (decisions.dedicatedSigningSecret) {
		lines.push('SIGNED_URL_SECRET=dev-signed-url-secret-change-me-please-32ch');
	}

	if (decisions.mfa || layers.extras.webhooks) {
		lines.push(
			'FEATURE_FIELD_ENCRYPTION=false',
			'# Keep lookupKey stable when rotating activeKeyId and retain old encryptionKeys for reads.',
			'# The CLI creates private per-app keys in .env. Supply separate production keys.',
			'KMS_ENCRYPTION_KEYRING=',
		);
	}

	if (layers.extras.metrics) {
		lines.push('METRICS_TOKEN=dev-metrics-token-change-me');
	}

	if (decisions.scim) {
		lines.push(
			'SCIM_BEARER_TOKEN=dev-scim-token-change-me',
			'# Tenant-only credentials: remove SCIM_BEARER_TOKEN and set SCIM_TENANT_TOKENS.',
		);
	}

	if (layers.mail === 'smtp') {
		lines.push(
			'MAIL_HOST=localhost',
			'MAIL_PORT=1025',
			`MAIL_FROM=noreply@${projectName}.local`,
			'# Only for local Mailpit; production must use authenticated TLS.',
			'MAIL_SECURE=false',
			'MAIL_ALLOW_INSECURE_LOCAL=true',
			'MAIL_TIMEOUT_MS=10000',
		);
	}

	lines.push('# LOG_LEVEL=info');
	lines.push('# TRUSTED_PROXIES=10.0.0.0/8', '# Or, for fixed proxy depth: TRUSTED_PROXY_HOPS=1');

	return `${lines.join('\n')}\n`;
}

export { renderEnvExample, renderPostgresAppRoleInitSql, testDatabaseUrl };
