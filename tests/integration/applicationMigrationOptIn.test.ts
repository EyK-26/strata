import { expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createServiceToken } from '@getstrata/core/contracts/token';
import type { SQL } from 'bun';

import {
	type AppDefinition,
	type ApplicationAuthServices,
	defineApp,
} from '../../src/bootstrap/application';
import { ensureDatabase } from '../../src/bootstrap/databaseCommands';
import { encryptionKeyring } from '../helpers/encryptionKeyring';
import { UNOPENED_POSTGRES } from '../helpers/isolatedPostgres';
import { withPostgresProvisioningFixture } from '../helpers/postgresProvisioningFixture';

for (const APP_ENV of ['development', 'test', 'production', 'staging']) {
	test(`bootstrap in ${APP_ENV} leaves schema changes opt-in`, () =>
		withPostgresProvisioningFixture((fixture) =>
			verifyMigration({
				runtimeUrl: fixture.connectionUrl(fixture.runtimeRole),
				migrationUrl: fixture.connectionUrl(fixture.ownerRole),
				ownerRole: fixture.ownerRole,
				admin: fixture.admin,
			}),
		));

	async function verifyMigration(database: {
		runtimeUrl: string;
		migrationUrl: string;
		ownerRole: string;
		admin: Pick<SQL, 'unsafe'>;
	}) {
		const root = await mkdtemp(join(tmpdir(), 'migration-opt-in-'));

		const provisions: boolean[] = [];

		let migrations = 0;

		let databaseReads = 0;

		const canProvision = APP_ENV === 'development' || APP_ENV === 'test';

		const definition: AppDefinition<ApplicationAuthServices> = {
			root,
			frontend: 'api',
			tenancy: 'none',
			models: [],
			repositories: [],
			database: () => {
				databaseReads++;

				return { url: database.runtimeUrl, max: 2 };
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
		};

		const app = defineApp({
			...definition,
			migrate: async () => {
				migrations++;
			},
		});

		const builtIn = defineApp(definition);

		const environment = {
			APP_ENV,
			APP_URL: 'https://migration-opt-in.example.test',
			// The app receives its isolated connection from database(), independent of defaults.
			APP_DATABASE_URL: UNOPENED_POSTGRES.url,
			MIGRATION_DATABASE_URL: database.migrationUrl,
			CACHE_DRIVER: 'array',
			QUEUE_DRIVER: 'sync',
			MAIL_DRIVER: 'smtp',
			MAIL_HOST: 'smtp.example.test',
			MAIL_FROM: 'noreply@example.test',
			OTEL_SDK_DISABLED: 'true',
			AUTH_DEV_HEADERS: 'false',
			TENANT_DEV_HEADERS: 'false',
			TOKEN_HASH_PEPPER: 'p'.repeat(32),
			SESSION_SECRET: 'migration-opt-in-session-secret-of-sufficient-length',
			SIGNED_URL_SECRET: 'migration-opt-in-signing-secret-of-sufficient-length',
			// MFA is on by default, and production requires its keyring.
			KMS_ENCRYPTION_KEYRING: encryptionKeyring(),
		};

		try {
			await mkdir(join(root, 'src/db/migrations'), { recursive: true });

			await Bun.write(
				join(root, 'src/db/migrations/0001_witness.ts'),
				`
export default {
	name: '0001_witness',
	async up(db) { await db.unsafe('CREATE TABLE migration_witness (id integer)'); },
	async down(db) { await db.unsafe('DROP TABLE migration_witness'); },
};
`,
			);

			for (const options of [{}, { migrate: true }]) {
				const boot = await app.bootstrapApp({ ...options, environment });

				try {
					expect(migrations).toBe(options.migrate ? 1 : 0);
					expect(provisions.at(-1)).toBe(options.migrate === true && canProvision);
				} finally {
					expect((await boot.application.stop()).successful).toBe(true);
				}
			}

			expect(provisions).toEqual([false, canProvision]);
			expect(databaseReads).toBe(2);
			provisions.length = 0;
			databaseReads = 0;

			for (const options of [{}, { migrate: true }]) {
				const boot = await builtIn.bootstrapApp({ ...options, environment });

				try {
					expect(
						await database.admin.unsafe(`SELECT pg_get_userbyid(relowner) AS owner
						FROM pg_class WHERE oid = to_regclass('public.migration_witness')`),
					).toEqual(options.migrate ? [{ owner: database.ownerRole }] : []);
				} finally {
					expect((await boot.application.stop()).successful).toBe(true);
				}
			}

			expect(provisions).toEqual([false, canProvision]);
			expect(databaseReads).toBe(2);

			if (APP_ENV === 'test') {
				const shutdownEnvironment = { ...environment, SHUTDOWN_TIMEOUT_MS: '25' };

				const release = Promise.withResolvers<void>();

				const boot = await app.bootstrapApp({
					environment: shutdownEnvironment,
					providers: [
						{
							name: 'shutdown-budget',
							setup: async (scope) => {
								await scope.acquire({
									name: 'shutdown-budget.witness',
									open: () => ({ ok: true, value: true }),
									drain: () => release.promise,
									close: () => undefined,
								});
							},
						},
					],
				});

				shutdownEnvironment.SHUTDOWN_TIMEOUT_MS = '30000';

				const stop = boot.application.stop();

				let timer: ReturnType<typeof setTimeout> | undefined;

				const deadline = new Promise<never>((_, reject) => {
					timer = setTimeout(
						() => reject(new Error('Configured shutdown timeout was ignored.')),
						500,
					);
				});

				try {
					expect(boot.config.shutdownTimeoutMs).toBe(25);
					const result = await Promise.race([stop, deadline]);

					expect(result.successful).toBe(false);
					expect(result.timedOut).toBe(true);
				} finally {
					clearTimeout(timer);
					release.resolve();
					await boot.application.completion;
				}
			}
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	}
}

test('database resolution never provisions implicitly and explicit production provisioning stays guarded', async () => {
	for (const production of [false, true]) {
		expect(
			await ensureDatabase({
				runtimeUrl: UNOPENED_POSTGRES.url,
				production,
			}),
		).toBe(UNOPENED_POSTGRES.url);
	}

	await expect(
		ensureDatabase({
			runtimeUrl: UNOPENED_POSTGRES.url,
			production: true,
			provision: true,
		}),
	).rejects.toThrow('MIGRATION_DATABASE_URL');
});
