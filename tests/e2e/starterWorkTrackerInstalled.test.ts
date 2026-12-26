import { expect } from 'bun:test';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { encryptionKeyring } from '../helpers/encryptionKeyring.ts';
import { createGeneratedSecurityApp } from '../helpers/generatedSecurityApp.ts';
import {
	postgresAdminReachable,
	redisReachable,
	testWithInfrastructure,
} from '../helpers/infrastructure.ts';

for (const [tenancy, transport, frontend] of [
	['rls', 'cookie', 'react'],
	['rls', 'token', 'api'],
] as const) {
	testWithInfrastructure(
		redisReachable && postgresAdminReachable,
		'Redis or the Postgres administrator (MIGRATION_DATABASE_URL) is not reachable',
	)(
		`installed work tracker ${tenancy}/${transport} shares tenant-safe audited transactional workflow`,
		async () => {
			const fixture = await createGeneratedSecurityApp(
				tenancy,
				[`--frontend=${frontend}`, `--auth=${transport}`, '--no-scim', '--no-metrics'],
				{ sources: true, reference: 'work-tracker' },
			);

			try {
				const types = Bun.spawnSync([process.execPath, 'run', 'check'], {
					cwd: fixture.app,
					stdout: 'pipe',
					stderr: 'pipe',
					timeout: 30000,
				});

				expect(types.exitCode, types.stdout.toString() + types.stderr.toString()).toBe(0);
				await writeFile(
					join(fixture.app, 'acceptance.ts'),
					await readFile(join(import.meta.dir, '../fixtures/work-tracker/acceptance.ts.txt')),
				);
				const result = Bun.spawnSync([process.execPath, 'acceptance.ts'], {
					cwd: fixture.app,
					env: {
						...process.env,
						DATABASE_URL: fixture.runtimeUrl,
						APP_DATABASE_URL: fixture.runtimeUrl,
						OPERATIONS_DATABASE_URL: fixture.operationsUrl ?? '',
						MIGRATION_DATABASE_URL: fixture.migrationUrl,
						APP_ENV: 'local',
						APP_KEY_PREFIX: `work-tracker-${crypto.randomUUID()}`,
						FRONTEND_MODE: frontend,
						TENANCY_DRIVER: tenancy,
						AUTH_DEV_HEADERS: 'false',
						TENANT_DEV_HEADERS: 'true',
						...(transport === 'cookie'
							? { SESSION_SECRET: 'reference-acceptance-session-secret-1234567890' }
							: { SESSION_SECRET: '', CSRF_SECRET: 'reference-acceptance-csrf-secret-1234567890' }),
						TOKEN_HASH_PEPPER: 'reference-acceptance-pepper-secret-1234567890',
						SIGNED_URL_SECRET: 'reference-acceptance-signature-secret-1234567890',
						CACHE_DRIVER: 'array',
						QUEUE_DRIVER: 'sync',
						MAIL_DRIVER: 'log',
						WORK_TRACKER_TRANSPORT: transport,
						WORK_TRACKER_TENANCY: tenancy,
						KMS_ENCRYPTION_KEYRING: encryptionKeyring(),
						FEATURE_FIELD_ENCRYPTION: 'false',
					},
					stdout: 'pipe',
					stderr: 'pipe',
					timeout: 30000,
				});

				expect(result.exitCode, result.stdout.toString() + result.stderr.toString()).toBe(0);
				expect(result.stdout.toString()).toContain('"rollback":true');
				expect(result.stdout.toString()).toContain('"twoTenants":true');
				expect(result.stdout.toString()).toContain('"workerDelivery":true');
				expect(result.stdout.toString()).toContain('"idempotentRetry":true');

				expect(result.stdout.toString()).toContain('"rls":true');
			} finally {
				await fixture.close();
			}
		},
		120000,
	);
}
