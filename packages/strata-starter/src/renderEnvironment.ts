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

function envFlag(value: boolean): string {
	return value ? 'true' : 'false';
}

function postgresAppRoleEnvNotes(plan: StarterFeaturePlan): string[] {
	return [
		`# Runtime DATABASE_URL is ${GENERATED_POSTGRES_APP_ROLE} (NOSUPERUSER NOBYPASSRLS).`,
		'# MIGRATION_DATABASE_URL belongs to the explicit migration/provisioning process, never HTTP/workers.',
		'# Production provisioning also requires STRATA_APP_PASSWORD matching the restricted role credential.',
		'# STRATA_APP_PASSWORD=',
		'# db/ensure-postgres-app-role.sql is repeatable on an existing volume, not only docker-entrypoint-initdb.d.',
		plan.decisions.rls
			? '# RLS is selected in src/config/app.ts; production inspects pg_roles (rolsuper / rolbypassrls).'
			: '# This app has no tenancy; runtime traffic still requires the restricted PostgreSQL role.',
	];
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
		`FRONTEND_MODE=${layers.frontend}`,
		`CACHE_DRIVER=${layers.cache}`,
		`QUEUE_DRIVER=${layers.queue}`,
		`MAIL_DRIVER=${layers.mail}`,
		`AUTH_DEV_HEADERS=${envFlag(!decisions.users)}`,
		'FEATURE_PUBLIC_READS=false',
		'# kernel.route(handler, { auth: "public-read" }) defaults to requiring login.',
		'TENANT_DEV_HEADERS=false',
		'TOKEN_HASH_PEPPER=dev-token-pepper-change-me-please-32ch',
	];

	if (decisions.users) {
		lines.push(`FEATURE_REGISTRATION=${envFlag(layers.registration === true)}`);
	}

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
		);
	}

	if (decisions.github || decisions.oidc) {
		lines.push('FEATURE_OAUTH=true');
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
			'# For a private development IdP: OIDC_ALLOW_PRIVATE=true',
		);
	}

	if (decisions.github || decisions.oidc || decisions.saml) {
		lines.push('OAUTH_STATE_SECRET=dev-oauth-state-secret-change-me-please-32');
	}

	if (layers.extras.billing) {
		lines.push('FEATURE_BILLING=true', 'STRIPE_WEBHOOK_SECRET=whsec_change-me');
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
	} else {
		lines.push('CSRF_SECRET=dev-csrf-secret-change-me-please-32chars');
	}

	if (decisions.dedicatedSigningSecret) {
		lines.push('SIGNED_URL_SECRET=dev-signed-url-secret-change-me-please-32ch');
	}

	if (decisions.jwt) {
		lines.push(
			'JWT_SECRET=dev-jwt-secret-change-me-please-32chars',
			'JWT_TTL_SECONDS=3600',
			'JWT_KEY_ID=default',
		);
	}

	if (decisions.token) {
		lines.push('FEATURE_API_TOKENS=true', 'API_TOKEN_DEFAULT_EXPIRY_DAYS=30');
	}

	if (decisions.mfa) {
		lines.push(
			'FEATURE_MFA=true',
			'FEATURE_FIELD_ENCRYPTION=false',
			'# Keep lookupKey stable when rotating activeKeyId and retain old encryptionKeys for reads.',
			'# The CLI creates private per-app keys in .env. Supply separate production keys.',
			'KMS_ENCRYPTION_KEYRING=',
		);
	}

	if (decisions.emailVerification) {
		lines.push('FEATURE_EMAIL_VERIFICATION=true');
	}

	if (layers.extras.metrics) {
		lines.push('METRICS_TOKEN=dev-metrics-token-change-me');
	}

	if (decisions.scim) {
		lines.push(
			'FEATURE_SCIM=true',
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

export { renderEnvExample, renderPostgresAppRoleInitSql };
