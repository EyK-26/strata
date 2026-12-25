import { expect, spyOn, test } from 'bun:test';
import { ok } from 'node:assert/strict';
import { tmpdir } from 'node:os';

import type { AppModule } from '@getstrata/bootstrap/contracts';
import { defineEventListener } from '@getstrata/bootstrap/listeners';
import { defineRoutes, get } from '@getstrata/bootstrap/routes';
import { CACHE_TOKEN } from '@getstrata/core/cache/tokens';
import { MAIL_TOKEN, QUEUE_TOKEN } from '@getstrata/core/contracts/serviceTokens';
import { valueService } from '@getstrata/core/contracts/services';
import { createServiceToken } from '@getstrata/core/contracts/token';
import { createMfaSecretCodec } from '@getstrata/core/crypto/mfaSecret';
import { DB, defineModel, field } from '@getstrata/core/database/model';
import { Job, type JobContext } from '@getstrata/core/queue';
import { createQueueHandoff } from '@getstrata/core/queue/queueHandoff';
import { ensurePostgresAppRole } from '@getstrata/core/tenant/enableTenantRls';
import { currentTenant, runWithTenant } from '@getstrata/core/tenant/tenantContext';
import { SQL } from 'bun';

import {
	type AppDefinition,
	type ApplicationAuthServices,
	composeDefinition,
} from '../../src/bootstrap/application/compose';
import {
	createAccountServices,
	createGuestServices,
	defineAccountDirectory,
	defineAuth,
} from '../../src/bootstrap/auth/accounts';
import { testEnvironment } from '../../src/bootstrap/testDatabase';
import { mailFake } from '../../src/bootstrap/testing/fakes';
import { runTestSchedule } from '../../src/bootstrap/testing/schedule';
import { postgresUrlOptions } from '../../src/core/database/postgresNative';
import {
	ApiToken,
	AuthOneTimeToken,
	createAccountFlowSchema,
	User,
} from '../helpers/accountFlowFixture';
import { encryptionKeyring } from '../helpers/encryptionKeyring';
import { waitForHealthDegradation } from '../helpers/healthProbeExpiry';
import { UNOPENED_POSTGRES, withIsolatedPostgres } from '../helpers/isolatedPostgres';
import { withMigrationPostgres } from '../helpers/migrationPostgres';
import { createOperationsRole } from '../helpers/operationsRole';

function guestDefinition(
	overrides: Partial<AppDefinition<ApplicationAuthServices>> = {},
): AppDefinition<ApplicationAuthServices> {
	return {
		root: tmpdir(),
		frontend: 'api',
		tenancy: 'none',
		database: (environment) => ({ url: environment.APP_DATABASE_URL ?? UNOPENED_POSTGRES.url }),
		auth: {
			token: createServiceToken<ApplicationAuthServices>('fixture.guest-auth'),
			session: false,
			create: (options) =>
				createGuestServices(options, {
					...defineAuth({ guards: [] }),
					tenantTable: false,
					serverViews: false,
				}),
		},
		...overrides,
	};
}

test('command boot runs module jobs and due schedules through its owned services', () =>
	withIsolatedPostgres(async (fixture) => {
		const deliveries: string[] = [];

		const receiptToken = createServiceToken<string>('fixture.module-receipt');

		class ModuleReceipt extends defineModel({
			table: 'module_receipts',
			primaryKey: 'task_name',
			fields: { task_name: field.string() },
		}) {
			static $fillable = ['task_name'] as const;
			static $timestamps = false;
		}

		class SendReceipt extends Job {
			static override readonly jobName = 'module.receipt';

			async handle(_payload: object, context?: JobContext) {
				ok(context);
				deliveries.push(context.services.resolve(receiptToken));
				await ModuleReceipt.create({ task_name: 'receipts.sent' });
			}
		}

		const module: AppModule = {
			name: 'receipts',
			jobs: [SendReceipt],
			providers: [valueService(receiptToken, 'owned receipt')],
			schedule(schedule) {
				schedule.task('17 * * * *', `${this.name}.due`, async ({ taskName }) => {
					await ModuleReceipt.create({ task_name: taskName });
				});
			},
		};

		const systemJobs = [SendReceipt.jobName];

		const app = composeDefinition(
			guestDefinition({
				queueIdentity: {
					handoff: createQueueHandoff({
						key: crypto.getRandomValues(new Uint8Array(32)),
						audience: 'receipt-fixture',
					}),
					systemJobs,
				},
				register: {
					models: [ModuleReceipt],
					modules: [module, { name: 'unscheduled' }],
				},
			}),
		);

		systemJobs.length = 0;

		const environment = testEnvironment(
			{ TEST_DATABASE_URL: fixture.url, OTEL_SDK_DISABLED: 'true' },
			{},
		);

		ok(environment);
		const boot = await app.boot({ environment });

		try {
			expect(boot.testTools).toBeUndefined();
			const schedule = await boot.schedule();

			const command = {
				kind: 'command',
				actor: { kind: 'system', policy: 'fixture.receipts' },
			} as const;

			await boot.invoke(command, ({ database }) =>
				database.execute({
					text: 'CREATE TABLE module_receipts(task_name TEXT PRIMARY KEY)',
					params: [],
				}),
			);
			const receipt = boot.registry.create(SendReceipt.jobName);

			ok(receipt instanceof SendReceipt);
			await boot.invoke(command, () =>
				DB.transaction(async () => {
					await boot.queue.dispatch(receipt, {});
					expect(await ModuleReceipt.count()).toBe(0);
				}),
			);
			expect(deliveries).toEqual(['owned receipt']);
			expect(await runTestSchedule(schedule, new Date(2026, 11, 19, 22, 16))).toBe(0);
			expect(await runTestSchedule(schedule, new Date(2026, 11, 19, 22, 17))).toBe(1);
			expect(await runTestSchedule(schedule, new Date(2026, 11, 19, 22, 17))).toBe(0);
			const receipts = await boot.invoke(command, () => ModuleReceipt.all());

			expect(receipts.map((receipt) => receipt.id).sort()).toEqual([
				'receipts.due',
				'receipts.sent',
			]);
			expect(() => ModuleReceipt.query()).toThrow('active model scope');

			// A seed is one transaction with class queries ready.
			await expect(
				boot.seed(async ({ accounts }) => {
					await ModuleReceipt.create({}, { task_name: 'seeded' });
					accounts.create({ email: 'a@example.test', password: 'secret' });
				}),
			).rejects.toThrow('This application has no auth');
			expect(await boot.invoke(command, () => ModuleReceipt.count())).toBe(2);
		} finally {
			expect((await boot.application.stop()).successful).toBe(true);
		}
	}, 'module_runtime'));

test('testing tools replace the mail driver only on an explicitly selected test database', () =>
	withIsolatedPostgres(async (fixture) => {
		const mail = mailFake();

		const sent = { to: 'recipient@example.test', subject: 'Test fixture', body: 'Test message' };

		let defaultMailCreations = 0;

		const app = composeDefinition(
			guestDefinition({
				mail: () => {
					defaultMailCreations++;
					throw new Error('Default mail transport was selected.');
				},
			}),
		);

		await expect(
			app.boot({
				environment: { APP_ENV: 'test', APP_DATABASE_URL: fixture.url },
				testing: { mail: mail.driver },
			}),
		).rejects.toThrow('Testing tools require a dedicated database chosen by useApplication().');
		expect(defaultMailCreations).toBe(0);
		expect(mail.api.sent()).toEqual([]);

		const environment = testEnvironment(
			{ TEST_DATABASE_URL: fixture.url, OTEL_SDK_DISABLED: 'true' },
			{},
		);

		ok(environment);
		const boot = await app.boot({ environment, testing: { mail: mail.driver } });

		try {
			expect(boot.testTools).toBeDefined();
			await boot.context.container.resolve(MAIL_TOKEN).send(sent);
			expect(mail.api.sent()).toEqual([sent]);
			expect(defaultMailCreations).toBe(0);
		} finally {
			expect((await boot.application.stop()).successful).toBe(true);
		}
	}, 'test_mode'));

test('route inspection compiles the inventory and disposes its context without reaching deployment services', async () => {
	const trace: string[] = [];

	const app = composeDefinition(
		guestDefinition({
			ensureDatabase: async () => {
				throw new Error('Route inspection must not provision.');
			},
			migrate: async () => {
				throw new Error('Route inspection must not migrate.');
			},
			register: {
				listeners: [defineEventListener('receipt.sent', async () => {})],
				modules: [
					{
						name: 'receipts',
						models: [User],
						listeners: [{ name: 'send-mail', event: 'receipt.created', handle: async () => {} }],
						routes: defineRoutes({
							index: get('/receipts', () => {
								throw new Error('Route inspection must not execute a handler.');
							}),
						}),
					},
				],
			},
			createContextProviders: () => [
				{
					name: 'fixture.inspection',
					register({ onCleanup }) {
						trace.push('registered');
						onCleanup(() => {
							trace.push('disposed');
						});
					},
				},
			],
		}),
	);

	const { inventory, details } = await app.inspectRoutes({
		APP_ENV: 'test',
		APP_DATABASE_URL: UNOPENED_POSTGRES.url,
		API_PREFIX: '/stage/v2',
		REDIS_URL: 'redis://127.0.0.1:1',
		OTEL_SDK_DISABLED: 'true',
	});

	expect(details?.models[0]).toMatchObject({ name: 'User', table: 'users', primaryKey: 'id' });
	expect(details?.events).toEqual([
		'receipt.created -> send-mail (outbox)',
		'receipt.sent.listener',
	]);
	expect(details?.config).toMatchObject({ tenancy: 'none', frontend: 'api', production: false });
	expect(JSON.stringify(details)).not.toContain('127.0.0.1');
	expect(
		inventory
			.filter(({ path }) => path.endsWith('/receipts'))
			.map(({ method, path, implicitHead }) => ({ method, path, implicitHead })),
	).toEqual([
		{ method: 'GET', path: '/stage/v2/receipts', implicitHead: undefined },
		{ method: 'HEAD', path: '/stage/v2/receipts', implicitHead: true },
	]);
	expect(trace).toEqual(['registered', 'disposed']);
});

test('RLS account commands and schema health use the isolated operations login', async () => {
	let operations: Awaited<ReturnType<typeof createOperationsRole>> | undefined;

	try {
		await withMigrationPostgres(async (fixture) => {
			const admin = new SQL(postgresUrlOptions(fixture.url));

			try {
				await createAccountFlowSchema(admin);
				await admin.unsafe(
					"SELECT setval(pg_get_serial_sequence('tenant', 'id'), (SELECT max(id) FROM tenant))",
				);
				const keyring = encryptionKeyring();

				const secrets = createMfaSecretCodec({ KMS_ENCRYPTION_KEYRING: keyring });

				const readerSecret = secrets.protectMfaSecret('JBSWY3DPEHPK3PXP');

				await admin.unsafe(
					`INSERT INTO users (name, email, email_lookup, password, tenant_id, mfa_enabled, mfa_secret, mfa_recovery_codes, mfa_last_totp_step)
					VALUES ('Owner', 'owner@example.test', 'owner@example.test', 'fixture-password-hash', 1, TRUE, $1, 'fixture-keys', 90),
					('Reader', 'reader@example.test', 'reader@example.test', 'fixture-password-hash', 2, TRUE, $2, 'fixture-keys', 100)`,
					[secrets.protectMfaSecret('KRSXG5CCMFXGOIDB'), readerSecret],
				);
				await admin.unsafe('INSERT INTO sessions (id, user_id) SELECT name, id FROM users');
				await admin.unsafe(
					'INSERT INTO api_tokens (name, user_id, token_hash) SELECT name, id, email FROM users',
				);
				await admin.unsafe(
					"INSERT INTO auth_passkeys (id, user_id, name, public_key, counter, device_type, backed_up) SELECT name, id, name, 'fixture-key', 0, 'singleDevice', FALSE FROM users",
				);

				const runtime = new URL(fixture.runtimeUrl);

				await ensurePostgresAppRole(admin, {
					database: fixture.name,
					role: runtime.username,
					rls: true,
					preserveExistingRole: true,
				});
				operations = await createOperationsRole(fixture.url);

				const environment = testEnvironment(
					{
						TEST_DATABASE_URL: runtime.href,
						TEST_OPERATIONS_DATABASE_URL: operations.url,
						SESSION_SECRET: 'session-key-for-auth-fixture-long-enough',
						TOKEN_HASH_PEPPER: 'token-pepper-for-auth-fixture',
						KMS_ENCRYPTION_KEYRING: keyring,
						FEATURE_FIELD_ENCRYPTION: 'false',
						OTEL_SDK_DISABLED: 'true',
					},
					{ tenancy: 'rls' },
				);

				ok(environment);
				const base = guestDefinition({ tenancy: 'rls' });

				const directory = defineAccountDirectory({
					model: User,
					tokenModel: ApiToken,
					oneTimeTokenModel: AuthOneTimeToken,
					rls: true,
					emailLookup: true,
					tenantColumn: true,
					mfa: true,
					passkeys: true,
				});

				const jobWorkspaces: (number | undefined)[] = [];

				class NoteWorkspace extends Job {
					static override readonly jobName = 'module.note-workspace';

					async handle() {
						jobWorkspaces.push(currentTenant()?.id);
					}
				}

				const provisioning = composeDefinition({
					...base,
					register: {
						models: [User, ApiToken, AuthOneTimeToken],
						modules: [{ name: 'notes', jobs: [NoteWorkspace] }],
					},
					auth: {
						...base.auth,
						session: true,
						accounts: directory,
						create: (options) =>
							createAccountServices(
								options,
								{
									...defineAuth({ guards: ['api', 'session'] }),
									tenantTable: true,
									serverViews: false,
								},
								directory,
							),
					},
				});

				const commands = provisioning.accountCommands;

				ok(commands?.createWorkspace && commands.resetMfa);
				expect(commands.tenantRequired).toBe(true);
				expect(await commands.createWorkspace('accounts-team', environment)).toEqual({
					id: 3,
					slug: 'accounts-team',
				});
				await expect(commands.createWorkspace('accounts-team', environment)).rejects.toThrow(
					'A workspace with that slug already exists.',
				);
				expect(await admin.unsafe('SELECT id, slug FROM tenant ORDER BY id')).toEqual([
					{ id: 1, slug: 'one' },
					{ id: 2, slug: 'two' },
					{ id: 3, slug: 'accounts-team' },
				]);

				await expect(commands.resetMfa('unknown@example.test', environment)).rejects.toThrow(
					'Active account not found.',
				);
				await commands.resetMfa('OWNER@example.test', environment);
				expect(
					await admin.unsafe(
						'SELECT name, auth_version, mfa_enabled, mfa_secret, mfa_recovery_codes, mfa_last_totp_step::integer AS step, session_valid_after IS NOT NULL AS revoked FROM users ORDER BY id',
					),
				).toEqual([
					{
						name: 'Owner',
						auth_version: 1,
						mfa_enabled: false,
						mfa_secret: null,
						mfa_recovery_codes: null,
						step: null,
						revoked: true,
					},
					{
						name: 'Reader',
						auth_version: 0,
						mfa_enabled: true,
						mfa_secret: readerSecret,
						mfa_recovery_codes: 'fixture-keys',
						step: 100,
						revoked: false,
					},
				]);
				expect(
					await admin.unsafe(
						"SELECT id, 'session' AS kind FROM sessions UNION ALL SELECT name AS id, 'token' AS kind FROM api_tokens UNION ALL SELECT id, 'passkey' AS kind FROM auth_passkeys ORDER BY kind",
					),
				).toEqual([
					{ id: 'Reader', kind: 'passkey' },
					{ id: 'Reader', kind: 'session' },
					{ id: 'Reader', kind: 'token' },
				]);

				const command = await provisioning.boot({ environment });

				try {
					ok(command.mode === 'command');
					await command.seed(
						async ({ accounts }) => {
							const account = {
								email: 'Seeded@Example.test',
								password: 'Seeded!Password1',
								verified: true,
								attributes: { is_admin: true },
							};

							const seeded = await accounts.create(account);

							expect(await accounts.create(account)).toEqual({ id: seeded.id, created: false });
							await expect(
								accounts.create({ ...account, email: 'x@example.test', attributes: { nick: 1 } }),
							).rejects.toThrow('The User model has no column nick.');
						},
						{ workspaceId: 2 },
					);
					expect(
						await admin.unsafe(
							"SELECT u.tenant_id, u.is_admin, u.email_verified_at IS NOT NULL AS verified, m.tenant_id AS workspace, m.role, m.status FROM users u JOIN workspace_memberships m ON m.user_id = u.id WHERE u.email = 'seeded@example.test'",
						),
					).toEqual([
						{
							tenant_id: 2,
							is_admin: true,
							verified: true,
							workspace: 2,
							role: 'member',
							status: 'active',
						},
					]);
					await expect(
						command.seed(
							({ accounts }) => accounts.create({ email: 'y@example.test', password: 'x' }),
							{ workspaceId: 99 },
						),
					).rejects.toThrow('Workspace 99 does not exist');
					for (const statement of [
						"INSERT INTO tenant (slug) VALUES ('seeded-team')",
						"INSERT INTO workspace_memberships (tenant_id, user_id, role, status) SELECT 1, id, 'owner', 'active' FROM users LIMIT 1",
					]) {
						await expect(
							command.seed(({ database }) => database.execute({ text: statement, params: [] }), {
								workspaceId: 2,
							}),
						).rejects.toThrow('cannot create workspaces or write another workspace');
					}

					// Code a seed or a command calls reads the workspace it writes in as the current one.
					const cache = command.services.resolve(CACHE_TOKEN);

					const queue = command.services.resolve(QUEUE_TOKEN);

					const write = async (writer: string) => {
						await cache.put(writer, 'written');
						await queue.dispatch(new NoteWorkspace(), {});
					};

					const heldBy = (id: number) =>
						runWithTenant({ id, slug: 'probe' }, async () => [
							await cache.get<string>('seed'),
							await cache.get<string>('command'),
						]);

					await command.seed(() => write('seed'), { workspaceId: 2 });
					await command.commandScope.withWorkspace('2', () => write('command'));
					expect(jobWorkspaces).toEqual([2, 2]);
					expect(await heldBy(2)).toEqual(['written', 'written']);
					expect(await heldBy(1)).toEqual([undefined, undefined]);

					const account = { email: 'Script@Example.test', password: 'Script!Password1' };

					await command.commandScope.withWorkspace('2', (_database, accounts) =>
						accounts.create(account),
					);
					await expect(
						command.commandScope.withDatabase((_database, accounts) => accounts.create(account)),
					).rejects.toThrow('inside a workspace');
					await expect(command.commandScope.withWorkspace('99', () => {})).rejects.toThrow(
						'Workspace 99 does not exist',
					);
					await expect(command.commandScope.withWorkspace('0', () => {})).rejects.toThrow(
						'positive integer',
					);
					expect(
						await admin.unsafe(
							"SELECT m.tenant_id AS workspace, m.role, u.email_lookup, u.password LIKE '$argon2id$%' AS hashed FROM users u JOIN workspace_memberships m ON m.user_id = u.id WHERE u.email = 'script@example.test'",
						),
					).toEqual([
						{ workspace: 2, role: 'member', email_lookup: 'script@example.test', hashed: true },
					]);

					// A transaction can still fail as it commits; until then no account is announced.
					await admin.unsafe(
						'CREATE TABLE late_check (id INTEGER REFERENCES tenant (id) DEFERRABLE INITIALLY DEFERRED); GRANT INSERT ON late_check TO PUBLIC',
					);
					const printed = spyOn(console, 'log').mockImplementation(() => {});

					try {
						const late = (id: number, email: string) =>
							command.commandScope.withWorkspace('2', async (database, accounts) => {
								await accounts.create({ ...account, email });
								await database.execute({
									text: 'INSERT INTO late_check (id) VALUES ($1)',
									params: [id],
								});
							});

						await expect(late(99, 'late@example.test')).rejects.toThrow();
						expect(printed.mock.calls).toEqual([]);
						await late(2, 'kept@example.test');
						expect(printed.mock.calls).toEqual([['Created kept@example.test.']]);
					} finally {
						printed.mockRestore();
						await admin.unsafe('DROP TABLE late_check');
					}
				} finally {
					expect((await command.application.stop()).successful).toBe(true);
				}

				const boot = await provisioning.boot({
					mode: 'http',
					environment,
					server: { port: 0, native: { hostname: '127.0.0.1' } },
				});

				try {
					const health = new URL('/health', boot.server.url);

					const ready = await fetch(health);

					expect(ready.status).toBe(200);
					expect(await ready.text()).toBe('ok');
					await admin.unsafe(`REVOKE SELECT ON tenant FROM ${operations.role}`);
					const degraded = await waitForHealthDegradation(health);

					expect(await degraded.text()).toBe('degraded');
				} finally {
					expect((await boot.application.stop()).successful).toBe(true);
				}
			} finally {
				await admin.close();
			}
		}, 'rls_commands');
	} finally {
		await operations?.drop();
	}
});
