import { createHash } from 'node:crypto';

import { postgresOperationsRoleSql } from '#bootstrap/databaseCommands';
import { capability, type CapabilityName } from '#cli/capabilities';
import { exampleAddition } from '#cli/environmentFile';
import { postgresAppRoleSql } from '#core/tenant/enableTenantRls';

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

function postgresAppRoleEnvNotes(plan: StarterFeaturePlan): string[] {
	return [
		`# Runtime DATABASE_URL is ${GENERATED_POSTGRES_APP_ROLE} (NOSUPERUSER NOBYPASSRLS).`,
		'# MIGRATION_DATABASE_URL belongs to the explicit migration/provisioning process, never HTTP/workers.',
		'# db/ensure-postgres-app-role.sql is repeatable on an existing volume, not only docker-entrypoint-initdb.d.',
		plan.decisions.rls
			? '# RLS is selected in src/app.ts; production inspects pg_roles (rolsuper / rolbypassrls).'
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
		...(decisions.redis
			? [
					plan.services.docker.includes('redis')
						? '# bun test uses a Redis of its own, the redis-test service of Compose.'
						: '# bun test needs a Redis of its own: redis-server --port 6380',
					'TEST_REDIS_URL=redis://127.0.0.1:6380',
				]
			: []),
		`CACHE_DRIVER=${layers.cache}`,
		`QUEUE_DRIVER=${layers.queue}`,
		`MAIL_DRIVER=${layers.mail}`,
		'STORAGE_DRIVER=local',
		'AUTH_DEV_HEADERS=false',
		'FEATURE_PUBLIC_READS=false',
		'# Routes declared with auth: "public-read" require login unless this is true.',
		'TENANT_DEV_HEADERS=false',
		'TOKEN_HASH_PEPPER=dev-token-pepper-change-me-please-32ch',
		'# Account capabilities are in src/config/auth.ts. Production reads none of this file.',
	];

	const selected: Array<[boolean, CapabilityName]> = [
		[plan.layers.passkeys === true, 'passkeys'],
		[decisions.saml, 'saml'],
		[decisions.github, 'github'],
		[decisions.oidc, 'oidc'],
		[decisions.scim, 'scim'],
		[layers.extras.billing === true, 'billing'],
		[layers.extras.webhooks === true, 'webhooks'],
	];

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

	lines.push(
		'FEATURE_FIELD_ENCRYPTION=false',
		'# Keep lookupKey stable when rotating activeKeyId and retain old encryptionKeys for reads.',
		'# The CLI creates private per-app keys in .env. Supply separate production keys.',
		'KMS_ENCRYPTION_KEYRING=',
	);

	if (layers.extras.metrics) {
		lines.push('METRICS_TOKEN=dev-metrics-token-change-me');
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

	if (decisions.bearerApi) {
		selected.unshift([true, 'api-tokens']);
	}

	// Settings an application already has, such as the keyring above, are not repeated.
	for (const [enabled, name] of selected) {
		if (enabled) {
			const addition = exampleAddition(lines.join('\n'), capability(name).env);

			lines.push(...(addition.trim() ? addition.trim().split('\n') : []));
		}
	}

	lines.push('# LOG_LEVEL=info');
	lines.push('# TRUSTED_PROXIES=10.0.0.0/8', '# Or, for fixed proxy depth: TRUSTED_PROXY_HOPS=1');
	lines.push('# Local and development servers listen on 127.0.0.1 only; HOST=0.0.0.0 opens them.');

	return `${lines.join('\n')}\n`;
}

export { renderEnvExample, renderPostgresAppRoleInitSql, testDatabaseUrl };
