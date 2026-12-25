import { expect } from 'bun:test';
import { copyFile } from 'node:fs/promises';
import { join } from 'node:path';

import { encryptionKeyring } from '../helpers/encryptionKeyring';
import { createGeneratedSecurityApp } from '../helpers/generatedSecurityApp';
import { postgresAdminTest } from '../helpers/infrastructure';

for (const tenancy of ['none', 'rls'] as const) {
	postgresAdminTest(
		`installed browser verification resumes only the matching signed-in account (${tenancy})`,
		async () => {
			const fixture = await createGeneratedSecurityApp(
				tenancy,
				[
					'--frontend=react',
					'--auth=cookie',
					'--email-verification',
					'--no-saml',
					'--no-scim',
					'--no-metrics',
					'--no-docker',
					'--cache=array',
					'--queue=sync',
					'--mail=log',
				],
				{ runtimeRole: 'dedicated' },
			);

			try {
				await copyFile(
					join(import.meta.dir, '../fixtures/emailVerificationJourney.ts.txt'),
					join(fixture.app, 'verification-journey.test.ts'),
				);
				const result = Bun.spawnSync([process.execPath, 'test', './verification-journey.test.ts'], {
					cwd: fixture.app,
					env: {
						PATH: process.env.PATH,
						HOME: process.env.HOME,
						TEST_DATABASE_URL: fixture.runtimeUrl,
						TEST_OPERATIONS_DATABASE_URL: fixture.operationsUrl ?? '',
						TEST_MIGRATION_DATABASE_URL: fixture.migrationUrl,
						TENANCY_DRIVER: tenancy,
						APP_KEY_PREFIX: 'verification-journey',
						SESSION_SECRET: `${crypto.randomUUID()}${crypto.randomUUID()}`,
						TOKEN_HASH_PEPPER: `${crypto.randomUUID()}${crypto.randomUUID()}`,
						SIGNED_URL_SECRET: `${crypto.randomUUID()}${crypto.randomUUID()}`,
						KMS_ENCRYPTION_KEYRING: encryptionKeyring('a'.repeat(64)),
						LOG_LEVEL: 'warn',
						OTEL_SDK_DISABLED: 'true',
					},
					stdout: 'pipe',
					stderr: 'pipe',
					timeout: 60_000,
				});

				expect(result.exitCode, result.stdout.toString() + result.stderr.toString()).toBe(0);
			} finally {
				await fixture.close();
			}
		},
		90_000,
	);
}
