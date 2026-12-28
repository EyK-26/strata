import { createHash } from 'node:crypto';

import { capability, type CapabilityName } from '#cli/capabilities';
import { exampleAddition } from '#cli/environmentFile';

import {
	defaultDatabaseUrl,
	defaultMigrationDatabaseUrl,
	defaultOperationsDatabaseUrl,
	GENERATED_POSTGRES_APP_ROLE,
} from './databaseDefaults.ts';
import type { Decisions } from './decisions.ts';

function postgresAppRoleEnvNotes({ workspaces }: Decisions): string[] {
	return [
		`# Runtime DATABASE_URL is ${GENERATED_POSTGRES_APP_ROLE} (NOSUPERUSER NOBYPASSRLS).`,
		'# MIGRATION_DATABASE_URL belongs to the explicit migration/provisioning process, never HTTP/workers.',
		workspaces
			? '# src/app.ts turns workspaces on; production inspects pg_roles (rolsuper / rolbypassrls).'
			: '# This app has no workspaces; runtime traffic still requires the restricted PostgreSQL role.',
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

function renderEnvExample(projectName: string, decisions: Decisions): string {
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
		...postgresAppRoleEnvNotes(decisions),
		`MIGRATION_DATABASE_URL=${defaultMigrationDatabaseUrl(projectName)}`,
		...(decisions.workspaces
			? [
					'# Dedicated operations login; production credentials are managed externally.',
					`OPERATIONS_DATABASE_URL=${defaultOperationsDatabaseUrl(projectName)}`,
				]
			: []),
		'# `bun run test` uses its own database; `bun run db:migrate:test` creates and migrates it.',
		`TEST_DATABASE_URL=${testDatabaseUrl(defaultDatabaseUrl(projectName))}`,
		`TEST_MIGRATION_DATABASE_URL=${testDatabaseUrl(defaultMigrationDatabaseUrl(projectName))}`,
		...(decisions.workspaces
			? [
					`TEST_OPERATIONS_DATABASE_URL=${testDatabaseUrl(defaultOperationsDatabaseUrl(projectName))}`,
				]
			: []),
		...(decisions.redis
			? [
					'# `bun run test` uses a Redis of its own, the redis-test service of Compose.',
					'TEST_REDIS_URL=redis://127.0.0.1:6380',
				]
			: []),
		`CACHE_DRIVER=${decisions.redisCache ? 'redis' : 'array'}`,
		`QUEUE_DRIVER=${decisions.redisQueue ? 'redis' : 'sync'}`,
		`MAIL_DRIVER=${decisions.smtp ? 'smtp' : 'log'}`,
		'STORAGE_DRIVER=local',
		'AUTH_DEV_HEADERS=false',
		'WORKSPACE_DEV_HEADERS=false',
		'TOKEN_HASH_PEPPER=dev-token-pepper-change-me-please-32ch',
		'# Account capabilities are in src/config/auth.ts. Production reads none of this file.',
	];

	const { extras } = decisions;

	const selected: Array<[boolean, CapabilityName]> = [
		[decisions.token, 'api-tokens'],
		[extras.passkeys, 'passkeys'],
		[extras.saml, 'saml'],
		[extras.github, 'github'],
		[extras.oidc, 'oidc'],
		[extras.scim, 'scim'],
		[extras.billing, 'billing'],
		[extras.webhooks, 'webhooks'],
	];

	if (decisions.redis) {
		lines.push(
			'REDIS_PASSWORD=dev-redis-change-me',
			'REDIS_URL=redis://:dev-redis-change-me@127.0.0.1:6379',
		);
	}

	// Sessions and flash messages are signed; without them, account links have their own secret.
	lines.push(
		decisions.cookie
			? 'SESSION_SECRET=dev-session-secret-change-me-please-32ch'
			: 'SIGNED_URL_SECRET=dev-signed-url-secret-change-me-please-32ch',
	);

	lines.push(
		'# Keep lookupKey stable when rotating activeKeyId and retain old encryptionKeys for reads.',
		'# The CLI creates private per-app keys in .env. Supply separate production keys.',
		'KMS_ENCRYPTION_KEYRING=',
	);

	if (extras.metrics) {
		lines.push('METRICS_TOKEN=dev-metrics-token-change-me');
	}

	if (decisions.smtp) {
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

export { renderEnvExample, testDatabaseUrl };
