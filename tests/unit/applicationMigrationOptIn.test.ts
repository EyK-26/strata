import { expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createServiceToken } from '@getstrata/core/contracts/token';

import { type ApplicationAuthServices, defineApp } from '../../src/bootstrap/application';
import { ensureDatabase } from '../../src/bootstrap/databaseCommands';
import {
	createIsolatedPostgres,
	isolatedConnection,
	UNOPENED_POSTGRES,
} from '../helpers/isolatedPostgres';

for (const APP_ENV of ['development', 'test', 'production', 'staging']) {
	test(`bootstrap in ${APP_ENV} leaves schema changes opt-in`, async () => {
		const root = await mkdtemp(join(tmpdir(), 'migration-opt-in-'));

		const database = await createIsolatedPostgres('migration_opt_in');

		const provisions: boolean[] = [];

		let migrations = 0;

		const app = defineApp({
			root,
			frontend: 'api',
			tenancy: 'none',
			models: [],
			repositories: [],
			database: () => isolatedConnection(database),
			migrate: async () => {
				migrations++;
			},
			ensureDatabase: async ({ provision }) => {
				provisions.push(provision);
			},
			outbox: { listeners: [] },
			auth: {
				token: createServiceToken<ApplicationAuthServices>('migration-opt-in.auth'),
				create: () => ({
					metadata: () => ({
						authenticate: async () =>
							({ status: 'absent', user: null, credentialSource: null }) as const,
						memberships: async () => [],
						userTenantId: async () => 1,
						tenant: async () => null,
					}),
					config: {
						signatureSecret: 'test-secret',
						sessionCookie: { cookieName: 'test_session', production: false },
						passwordConfirmation: {
							secret: 'test-secret',
							cookieName: 'test_confirm',
							ttlSeconds: 60,
						},
					},
				}),
			},
		});

		const environment = {
			APP_ENV,
			APP_URL: 'https://migration-opt-in.example.test',
			// The app receives its isolated connection from database(), independent of defaults.
			APP_DATABASE_URL: UNOPENED_POSTGRES.url,
			CACHE_DRIVER: 'array',
			QUEUE_DRIVER: 'sync',
			MAIL_DRIVER: 'smtp',
			OTEL_SDK_DISABLED: 'true',
			AUTH_DEV_HEADERS: 'false',
			TENANT_DEV_HEADERS: 'false',
			TOKEN_HASH_PEPPER: 'p'.repeat(32),
			SESSION_SECRET: 'migration-opt-in-session-secret-of-sufficient-length',
			SIGNED_URL_SECRET: 'migration-opt-in-signing-secret-of-sufficient-length',
		};

		try {
			for (const options of [{}, { migrate: true }]) {
				const boot = await app.bootstrapApp({ ...options, environment });

				try {
					expect(migrations).toBe(options.migrate ? 1 : 0);
					expect(provisions.at(-1)).toBe(
						options.migrate === true && !['production', 'staging'].includes(APP_ENV),
					);
				} finally {
					expect((await boot.application.stop()).successful).toBe(true);
				}
			}
		} finally {
			await Promise.all([database.drop(), rm(root, { recursive: true, force: true })]);
		}
	});
}

test('database resolution never provisions implicitly and explicit production provisioning stays guarded', async () => {
	for (const production of [false, true]) {
		expect(
			await ensureDatabase({
				driver: 'pgsql',
				runtimeUrl: UNOPENED_POSTGRES.url,
				production,
			}),
		).toBe(UNOPENED_POSTGRES.url);
	}

	await expect(
		ensureDatabase({
			driver: 'pgsql',
			runtimeUrl: UNOPENED_POSTGRES.url,
			production: true,
			provision: true,
		}),
	).rejects.toThrow('MIGRATION_DATABASE_URL');
});
