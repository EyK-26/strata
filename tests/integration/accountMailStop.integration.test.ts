/** A stop that begins during a registration: the mail of the new account still goes out. */
import { expect, test } from 'bun:test';

import { SQL } from 'bun';

import { createFrameworkSchemaMigration } from '#core/database/migrations/runner';
import { defineModel } from '#core/database/modelAuthoring';
import type { MailMessage } from '#core/mail/mailer';

import { createAccountSchemaMigration } from '../../src/bootstrap/auth/accountSchema';
import { defineAuth } from '../../src/bootstrap/auth/accounts';
import { withMigrationDatabase } from '../../src/bootstrap/databaseCommands';
import { postgresUrlOptions } from '../../src/core/database/postgresNative';
import { userFields } from '../helpers/accountFlowFixture';
import { defineTestApplication } from '../helpers/definedApplication';
import { encryptionKeyring } from '../helpers/encryptionKeyring';
import { isolatedConnection } from '../helpers/isolatedPostgres';

const EMAIL = 'new@example.test';

const { tenant_id: _workspace, ...fields } = userFields;

/** An account of an application without workspaces. */
class User extends defineModel({ table: 'users', fields }) {
	static $fillable = ['name', 'email', 'email_lookup', 'password'] as const;
	static $timestamps = false;
}

test('a registration that ends while the server stops still sends its mail', async () => {
	const sending = Promise.withResolvers<void>();

	const release = Promise.withResolvers<void>();

	const sent: MailMessage[] = [];

	const { app, database, environment, cleanup } = await defineTestApplication(
		{
			auth: defineAuth({ model: User, guards: ['session'], registration: true }) as never,
			mail: () => ({
				async send(message) {
					sending.resolve();
					await release.promise;
					sent.push(message);
				},
			}),
		},
		'account_mail_stop',
	);

	const admin = new SQL({ ...postgresUrlOptions(database.url), max: 2 });

	try {
		await withMigrationDatabase(
			isolatedConnection(database),
			async (db) => {
				await createFrameworkSchemaMigration('0001_framework', { rls: false }).up(db);
				await createAccountSchemaMigration('0002_accounts', { rls: false }).up(db);
			},
			{ environment: { MIGRATION_DATABASE_URL: database.url }, grantRuntimePrivileges: false },
		);

		const booted = await app.boot({
			mode: 'http',
			environment: {
				...environment,
				APP_URL: 'http://127.0.0.1',
				KMS_ENCRYPTION_KEYRING: encryptionKeyring(),
				TOKEN_HASH_PEPPER: 'test-application-token-pepper-of-sufficient-length',
			},
			server: { port: 0, native: { hostname: '127.0.0.1' } },
		});

		try {
			const { url } = booted.server;

			const issued = await fetch(new URL('/api/v1/auth/csrf', url));

			const { token } = (await issued.json()) as { token: string };

			const register = () =>
				fetch(new URL('/api/v1/auth/register', url), {
					method: 'POST',
					headers: {
						cookie: issued.headers
							.getSetCookie()
							.map((cookie) => cookie.split(';')[0])
							.join('; '),
						origin: new URL(url).origin,
						'content-type': 'application/json',
						'x-csrf-token': token,
					},
					body: JSON.stringify({ name: 'New', email: EMAIL, password: 'correct-horse-battery' }),
				});

			const { answer, stopping } = await admin.begin(async (holder) => {
				// The account cannot be written until this transaction ends.
				await holder.unsafe('LOCK TABLE users IN SHARE ROW EXCLUSIVE MODE');

				const registering = register();

				for (;;) {
					const [waiting] = await admin.unsafe<{ count: number }[]>(
						"SELECT count(*)::int AS count FROM pg_locks WHERE relation = 'users'::regclass AND NOT granted",
					);

					if (waiting?.count) {
						break;
					}

					await Bun.sleep(5);
				}

				return { answer: registering, stopping: booted.application.stop() };
			});

			expect((await answer).status).toBe(201);
			// The stop cannot end before the mail server has taken the mail and answered.
			expect(await Promise.race([stopping, sending.promise])).toBeUndefined();
			expect(await Promise.race([stopping, Bun.sleep(100)])).toBeUndefined();
			release.resolve();
			expect((await stopping).successful).toBe(true);
			expect(sent).toEqual([expect.objectContaining({ to: EMAIL, subject: 'Verify your email' })]);
		} finally {
			release.resolve();
			await booted.application.stop();
		}
	} finally {
		await admin.close();
		await cleanup();
	}
});
