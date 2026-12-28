import { expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { SQL } from 'bun';

import { composeApplication } from '../../src/bootstrap/application/compose';
import { encryptionKeyring } from '../helpers/encryptionKeyring';
import { withPostgresProvisioningFixture } from '../helpers/postgresProvisioningFixture';

for (const APP_ENV of ['development', 'test', 'production', 'staging']) {
	test(`bootstrap in ${APP_ENV} leaves schema changes opt-in`, () =>
		withPostgresProvisioningFixture((fixture) => {
			// Only a boot that may provision its roles needs an administrator.
			const ownerRole =
				APP_ENV === 'development' || APP_ENV === 'test'
					? decodeURIComponent(new URL(process.env.MIGRATION_DATABASE_URL ?? '').username)
					: fixture.ownerRole;

			return verifyMigration({
				runtimeUrl: fixture.connectionUrl(fixture.runtimeRole),
				migrationUrl: fixture.connectionUrl(ownerRole),
				ownerRole,
				admin: fixture.admin,
			});
		}));

	async function verifyMigration(database: {
		runtimeUrl: string;
		migrationUrl: string;
		ownerRole: string;
		admin: Pick<SQL, 'unsafe'>;
	}) {
		const root = await mkdtemp(join(tmpdir(), 'migration-opt-in-'));

		const app = composeApplication({ name: 'test' }, { root });

		const environment = {
			APP_ENV,
			APP_URL: 'https://migration-opt-in.example.test',
			DATABASE_URL: database.runtimeUrl,
			MIGRATION_DATABASE_URL: database.migrationUrl,
			CACHE_DRIVER: 'array',
			QUEUE_DRIVER: 'sync',
			MAIL_DRIVER: 'smtp',
			STORAGE_DRIVER: 'local',
			MAIL_HOST: 'smtp.example.test',
			MAIL_FROM: 'noreply@example.test',
			OTEL_SDK_DISABLED: 'true',
			AUTH_DEV_HEADERS: 'false',
			WORKSPACE_DEV_HEADERS: 'false',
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
				const boot = await app.boot({ ...options, environment });

				try {
					expect(
						await database.admin.unsafe(`SELECT pg_get_userbyid(relowner) AS owner
						FROM pg_class WHERE oid = to_regclass('public.migration_witness')`),
					).toEqual(options.migrate ? [{ owner: database.ownerRole }] : []);
				} finally {
					expect((await boot.application.stop()).successful).toBe(true);
				}
			}

			if (APP_ENV === 'test') {
				const shutdownEnvironment = { ...environment, SHUTDOWN_TIMEOUT_MS: '25' };

				const release = Promise.withResolvers<void>();

				const boot = await app.boot({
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
