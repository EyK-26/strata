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
			? '# Production TENANCY_DRIVER=rls inspects pg_roles (rolsuper / rolbypassrls), not only the URL username.'
			: '# This app is not TENANCY_DRIVER=rls; still do not point runtime traffic at the postgres superuser.',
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
	password: GENERATED_POSTGRES_APP_PASSWORD,
})}${operations}COMMIT;
`;
}

function renderEnvExample(projectName: string, plan: StarterFeaturePlan): string {
	const layers = plan.layers;

	const lines = [
		`APP_NAME=${projectName}`,
		`APP_KEY_PREFIX=${projectName}`,
		'APP_ENV=local',
		'PORT=3000',
		'# Optional TCP listen address, separate from public APP_URL / tenant hosts.',
		'# HOST=0.0.0.0',
		'# Total graceful shutdown budget in milliseconds; keep deployment grace longer.',
		'SHUTDOWN_TIMEOUT_MS=30000',
		'APP_URL=http://localhost:3000',
		'# Opt-in for HTTPS termination with a preserved public Host; does not trust forwarding headers.',
		'# CSRF_TARGET_ORIGIN=https://app.example.com',
		`DATABASE_URL=${defaultDatabaseUrl(projectName)}`,
		...postgresAppRoleEnvNotes(plan),
		`MIGRATION_DATABASE_URL=${defaultMigrationDatabaseUrl(projectName)}`,
		...(plan.decisions.rls
			? [
					'# Dedicated local RLS operations login: BYPASSRLS, DML only; never use for request traffic.',
					`OPERATIONS_DATABASE_URL=${defaultOperationsDatabaseUrl(projectName)}`,
					'# Production/staging operations credentials and grants must be managed externally.',
				]
			: []),
		'# Optional. Point runtime at a different database than DATABASE_URL.',
		'# APP_DATABASE_URL=',
		`FRONTEND_MODE=${layers.frontend}`,
		`TENANCY_DRIVER=${layers.tenancy}`,
		`CACHE_DRIVER=${layers.cache}`,
		`QUEUE_DRIVER=${layers.queue}`,
		`MAIL_DRIVER=${layers.mail}`,
		`AUTH_DEV_HEADERS=${envFlag(!plan.decisions.users)}`,
		...(plan.decisions.bearerApi
			? [
					'# Opt in to HTTP Basic authentication on HTTPS deployments only.',
					'AUTH_BASIC_ENABLED=false',
				]
			: []),
	];

	lines.push(
		'# Scheduler coordination defaults to Redis in production, one process in development.',
	);
	lines.push('# SCHEDULER_COORDINATION=redis');
	lines.push('APP_DEBUG=false');
	lines.push('TENANT_DEV_HEADERS=false');
	lines.push('# Development-only anonymous x-tenant-id selection; never enable in production.');
	lines.push('FEATURE_PUBLIC_READS=false');
	lines.push('# kernel.route(handler, { auth: "public-read" }) requires login when false.');
	lines.push(
		'# Public reads do not enable tenant headers. Production guest tenancy requires CORE_PUBLIC_TENANCY_TOKEN.',
	);
	lines.push('FEATURE_SIEM_EXPORT=false');
	lines.push('# SIEM_EXPORT_URL=');
	lines.push('# SIEM_EXPORT_TOKEN=');
	lines.push('# SIEM_EXPORT_BATCH_SIZE=100');
	lines.push('# SIEM_EXPORT_MAX_EVENTS=1000');
	lines.push('# SIEM_EXPORT_MAX_DURATION_MS=10000');
	lines.push('FEATURE_REGISTRATION=true');
	lines.push('FEATURE_SAML=false');
	lines.push('# SAML_IDP_SSO_URL=');
	lines.push('# SAML_IDP_CERT=');
	lines.push('# SAML_SP_ENTITY_ID=');
	lines.push('# SAML_ACS_URL=');
	lines.push('# SAML_IDP_ISSUER=');
	lines.push('# SAML_WANT_RESPONSE_SIGNED=');
	lines.push('# SAML_DISABLE_REQUESTED_AUTHN_CONTEXT=');

	const githubOn = Boolean(layers.extras.oauthGithub);

	const oidcOn = Boolean(layers.extras.oidc);

	lines.push(`FEATURE_OAUTH=${envFlag(githubOn || oidcOn)}`);

	if (githubOn) {
		lines.push('GITHUB_CLIENT_ID=');
		lines.push('GITHUB_CLIENT_SECRET=');
		lines.push('GITHUB_REDIRECT_URI=http://localhost:3000/auth/github/callback');
	} else {
		lines.push('# GITHUB_CLIENT_ID=');
		lines.push('# GITHUB_CLIENT_SECRET=');
		lines.push('# GITHUB_REDIRECT_URI=http://localhost:3000/auth/github/callback');
	}

	if (oidcOn) {
		lines.push('OIDC_ISSUER=http://127.0.0.1:8080');
		lines.push('OIDC_CLIENT_ID=');
		lines.push('OIDC_CLIENT_SECRET=');
		lines.push('OIDC_REDIRECT_URI=http://localhost:3000/auth/oidc/callback');
		lines.push(
			'# Loopback issuers are allowed when APP_ENV is not production. Other private IdPs:',
		);
		lines.push('# OIDC_ALLOW_PRIVATE=true');
	} else {
		lines.push('# OIDC_ISSUER=');
		lines.push('# OIDC_CLIENT_ID=');
		lines.push('# OIDC_CLIENT_SECRET=');
		lines.push('# OIDC_REDIRECT_URI=http://localhost:3000/auth/oidc/callback');
		lines.push('# OIDC_ALLOW_PRIVATE=true');
	}

	if (githubOn || oidcOn) {
		lines.push('OAUTH_STATE_SECRET=dev-oauth-state-secret-change-me-please-32');
	} else {
		lines.push('# OAUTH_STATE_SECRET=');
	}

	lines.push(
		'# --oidc encrypts PKCE in oidc_pkce (__Host-oidc_pkce in production); use createAuthorization().',
	);

	lines.push('# Explicit browser origins and application request headers (defaults stay enabled):');
	lines.push('# CORS_ALLOWED_ORIGINS=https://app.example.com');
	lines.push('# CORS_ADDITIONAL_ALLOWED_HEADERS=Idempotency-Key,X-Correlation-Id');

	const billingOn = Boolean(layers.extras.billing);

	lines.push(`FEATURE_BILLING=${envFlag(billingOn)}`);

	if (billingOn) {
		lines.push('STRIPE_WEBHOOK_SECRET=whsec_change-me');
	} else {
		lines.push('# STRIPE_WEBHOOK_SECRET=');
	}

	lines.push('# Outbound webhook deliveries (create-strata --webhooks). Local receivers:');
	lines.push('# WEBHOOK_ALLOW_PRIVATE=true');
	lines.push('# WEBHOOK_SIGNATURE_HEADER=');

	if (plan.decisions.redis) {
		lines.push('REDIS_PASSWORD=dev-redis-change-me');
		lines.push('REDIS_URL=redis://:dev-redis-change-me@127.0.0.1:6379');
	} else {
		lines.push('# REDIS_PASSWORD=');
		lines.push('# REDIS_URL=redis://127.0.0.1:6379');
	}

	if (plan.decisions.sessionSecret) {
		lines.push('SESSION_SECRET=dev-session-secret-change-me-please-32ch');
	} else {
		lines.push('# SESSION_SECRET=');
	}

	if (plan.decisions.users && !plan.decisions.cookie) {
		lines.push('CSRF_SECRET=dev-csrf-secret-change-me-please-32chars');
	}

	if (plan.decisions.dedicatedSigningSecret) {
		lines.push('SIGNED_URL_SECRET=dev-signed-url-secret-change-me-please-32ch');
	}

	if (plan.decisions.jwt) {
		lines.push('JWT_SECRET=dev-jwt-secret-change-me-please-32chars');
		lines.push('JWT_TTL_SECONDS=3600');
		lines.push('JWT_KEY_ID=default');
		lines.push('# JWT_VERIFY_KEYS={}');
		lines.push('# JWT_ISSUER=');
		lines.push('# JWT_AUDIENCE=');
	} else {
		lines.push('# JWT_SECRET=');
	}

	// Keys API tokens, password reset and verification tokens, and MFA recovery codes.
	lines.push('TOKEN_HASH_PEPPER=dev-token-pepper-change-me-please-32ch');

	if (plan.decisions.token) {
		lines.push('FEATURE_API_TOKENS=true');
		lines.push('API_TOKEN_DEFAULT_EXPIRY_DAYS=30');
	} else {
		lines.push('# FEATURE_API_TOKENS=false');
	}

	lines.push(`FEATURE_MFA=${envFlag(layers.extras.mfa)}`);

	// MFA needs encryption without changing the app's email storage/query contract.
	lines.push('FEATURE_FIELD_ENCRYPTION=false');
	lines.push(
		'# Keep lookupKey stable when rotating activeKeyId; retain old encryptionKeys for reads.',
	);
	lines.push('# The CLI creates private per-app keys in .env; supply production keys externally.');
	lines.push(layers.extras.mfa ? 'KMS_ENCRYPTION_KEYRING=' : '# KMS_ENCRYPTION_KEYRING=');

	lines.push(`FEATURE_EMAIL_VERIFICATION=${envFlag(layers.extras.emailVerification)}`);

	if (layers.extras.metrics) {
		lines.push('METRICS_TOKEN=dev-metrics-token-change-me');
	} else {
		lines.push('# METRICS_TOKEN=');
	}

	if (layers.extras.scim) {
		lines.push('FEATURE_SCIM=true');
		lines.push('SCIM_BEARER_TOKEN=dev-scim-token-change-me');
		lines.push('# For tenant-only access, remove SCIM_BEARER_TOKEN and set tenant credentials.');
		lines.push('# SCIM_TENANT_TOKENS=1:token-a');
	} else {
		lines.push('# FEATURE_SCIM=false');
		lines.push('# SCIM_BEARER_TOKEN=');
	}

	if (layers.mail === 'smtp') {
		lines.push('MAIL_HOST=localhost');
		lines.push('MAIL_PORT=1025');
		lines.push(`MAIL_FROM=noreply@${projectName}.local`);
		lines.push('# SMTP uses STARTTLS by default. Set MAIL_SECURE=true for implicit TLS.');
		lines.push('MAIL_SECURE=false');
		lines.push('# Only for unauthenticated Mailpit on loopback. Remove for deployment.');
		lines.push('MAIL_ALLOW_INSECURE_LOCAL=true');
		lines.push('MAIL_TIMEOUT_MS=10000');
	} else {
		lines.push('# MAIL_HOST=');
		lines.push('# MAIL_FROM=');
	}

	lines.push(
		'# Behind a reverse proxy, list its addresses or CIDR ranges so throttles, logs and sessions see the client.',
	);
	lines.push('# TRUSTED_PROXIES=10.0.0.0/8');
	lines.push(
		'# Or (not both), when the proxies have no stable addresses, the number in front of the app:',
	);
	lines.push('# TRUSTED_PROXY_HOPS=1');

	return `${lines.join('\n')}\n`;
}

export { renderEnvExample, renderPostgresAppRoleInitSql };
