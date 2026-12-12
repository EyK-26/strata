import { expect, test } from 'bun:test';
import { ok } from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
	type AppDefinition,
	type ApplicationAuthServices,
	type BootstrapOptions,
	type BootstrappedApp,
	defineApp,
} from '@getstrata/bootstrap/application';
import type { Application } from '@getstrata/core/contracts/application';
import { createServiceToken } from '@getstrata/core/contracts/token';

import { quoteSqlLiteral } from '../../src/core/tenant/postgresAppRole';
import { redisTest } from '../helpers/infrastructure';
import { withPostgresProvisioningFixture } from '../helpers/postgresProvisioningFixture';

async function withCommandFixture(
	work: (fixture: {
		boot: (
			mode?: BootstrapOptions['mode'],
			controls?: { operations?: boolean; rls?: boolean },
		) => Promise<BootstrappedApp>;
		mainRole: string;
		operationsRole: string;
	}) => Promise<void>,
) {
	await withPostgresProvisioningFixture(async (fixture) => {
		const root = await mkdtemp(join(tmpdir(), 'strata-command-operations-'));

		const owners: Application[] = [];

		const operationsRole = fixture.ownerRole.replace('strata_perm_owner_', 'strata_command_ops_');

		try {
			await fixture.admin
				.unsafe(`CREATE ROLE ${operationsRole} LOGIN PASSWORD ${quoteSqlLiteral(fixture.password)}
				NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOINHERIT BYPASSRLS`);
			fixture.ownRole(operationsRole);
			await fixture.admin
				.unsafe(`CREATE TABLE command_rows(id INTEGER PRIMARY KEY,tenant_id INTEGER NOT NULL);
				INSERT INTO command_rows VALUES (1,1),(2,2);
				ALTER TABLE command_rows ENABLE ROW LEVEL SECURITY;
				ALTER TABLE command_rows FORCE ROW LEVEL SECURITY;
				CREATE POLICY tenant_only ON command_rows USING
					(tenant_id=NULLIF(current_setting('app.tenant_id',true),'')::integer);
				GRANT USAGE ON SCHEMA public TO ${fixture.runtimeRole},${operationsRole};
				GRANT SELECT,INSERT ON command_rows TO ${fixture.runtimeRole},${operationsRole}`);

			const runtime = new URL(process.env.MIGRATION_DATABASE_URL ?? '');

			runtime.pathname = `/${fixture.databases[0]}`;
			runtime.username = fixture.runtimeRole;
			runtime.password = fixture.password;
			const privileged = new URL(runtime);

			privileged.username = operationsRole;

			const definition: AppDefinition<ApplicationAuthServices> = {
				root,
				database: () => ({ driver: 'pgsql', url: runtime.href, max: 3 }),
				frontend: 'api',
				tenancy: 'rls',
				models: [],
				repositories: [],
				outbox: { listeners: [] },
				routes: () => ({}),
				async migrate() {
					throw new Error('Fixture schema is prepared explicitly.');
				},
				auth: {
					token: createServiceToken<ApplicationAuthServices>('fixture.command.operations.auth'),
					create: () => ({
						metadata: () => ({
							authenticate: async () => ({ status: 'absent', user: null, credentialSource: null }),
							memberships: async () => [],
							userTenantId: async () => 1,
							tenant: async () => null,
						}),
						config: {
							signatureSecret: 'fixture-signature-secret',
							sessionCookie: { cookieName: 'fixture_session', production: false },
							passwordConfirmation: {
								secret: 'fixture-confirmation-secret',
								cookieName: 'fixture_confirmation',
								ttlSeconds: 60,
							},
						},
					}),
				},
			};

			await work({
				mainRole: fixture.runtimeRole,
				operationsRole,
				boot: (mode, controls = {}) =>
					defineApp({
						...definition,
						tenancy: controls.rls === false ? 'none' : 'rls',
					}).bootstrapApp({
						mode,
						server: { port: 0, native: { hostname: '127.0.0.1' } },
						environment: {
							APP_ENV: 'test',
							APP_URL: 'http://localhost:3000',
							DATABASE_URL: runtime.href,
							APP_DATABASE_URL: runtime.href,
							...(controls.operations === false
								? {}
								: { OPERATIONS_DATABASE_URL: privileged.href }),
							CACHE_DRIVER: 'array',
							QUEUE_DRIVER: 'sync',
							REDIS_URL: mode === 'worker' ? process.env.REDIS_URL : undefined,
							MAIL_DRIVER: 'log',
							OTEL_SDK_DISABLED: 'true',
							SESSION_SECRET: 'fixture-command-session-secret-of-sufficient-length',
							SIGNED_URL_SECRET: 'fixture-command-signing-secret-of-sufficient-length',
						},
						onConstructed(owner) {
							owners.push(owner);
						},
					}),
			});
		} finally {
			for (const owner of owners.reverse()) {
				expect((await owner.stop()).successful).toBe(true);
			}

			await rm(root, { recursive: true, force: true });
		}
	});
}

const envelope = {
	kind: 'command',
	actor: { kind: 'system', policy: 'fixture.command.operations' },
} as const;

test('only an isolated command boot exposes operations while invoke keeps its ordinary role', async () => {
	await withCommandFixture(async ({ boot, mainRole, operationsRole }) => {
		const command = await boot();

		const operations = command.operations;

		ok(operations);
		expect(operations).not.toBe(command.invoke);
		const checkMain = () =>
			command.invoke({ ...envelope, tenant: { id: 1 } }, async ({ database, policy }) => {
				const [identity] = await database.execute<{ role: string; unrestricted: boolean }>({
					text: 'SELECT current_user AS role, rolbypassrls AS unrestricted FROM pg_roles WHERE rolname=current_user',
					params: [],
				});

				expect(identity?.role).toBe(mainRole);
				expect(identity?.unrestricted).toBe(false);
				expect(await database.execute({ text: 'SELECT id FROM command_rows', params: [] })).toEqual(
					[],
				);
				await expect(
					Promise.resolve().then(() =>
						database.connection('operations').execute({ text: 'SELECT 1', params: [] }),
					),
				).rejects.toThrow();
				await policy.run(database, { kind: 'tenant', tenantId: 1 }, async (selected) => {
					expect(
						await selected.execute({ text: 'SELECT id FROM command_rows', params: [] }),
					).toEqual([{ id: 1 }]);
				});
			});

		await checkMain();
		await operations(envelope, async ({ database }) => {
			const [role] = await database.execute<{ role: string; unrestricted: boolean }>({
				text: 'SELECT current_user AS role, rolbypassrls AS unrestricted FROM pg_roles WHERE rolname=current_user',
				params: [],
			});

			expect(role?.role).toBe(operationsRole);
			expect(role?.unrestricted).toBe(true);
			expect(
				await database.execute({ text: 'SELECT id FROM command_rows ORDER BY id', params: [] }),
			).toEqual([{ id: 1 }, { id: 2 }]);
			await expect(
				database.transaction(async (selected) => {
					await selected.execute({ text: 'INSERT INTO command_rows VALUES (3,2)', params: [] });
					throw new Error('Roll back the whole operations write.');
				}),
			).rejects.toThrow('Roll back the whole operations write.');
			expect(
				await database.execute({ text: 'SELECT id FROM command_rows ORDER BY id', params: [] }),
			).toEqual([{ id: 1 }, { id: 2 }]);
			await database.transaction(async (selected) => {
				await selected.execute({ text: 'INSERT INTO command_rows VALUES (3,2)', params: [] });
			});
		});
		await checkMain();
		expect((await command.application.stop()).successful).toBe(true);
		await expect(operations(envelope, async () => true)).rejects.toThrow('APPLICATION_NOT_READY');

		for (const controls of [{ operations: false }, { rls: false }]) {
			await expect(boot('command', controls)).rejects.toThrow('OPERATIONS_DATABASE_URL');
		}

		{
			const ordinary = await boot('command', { operations: false, rls: false });

			expect(ordinary.operations).toBeUndefined();
			expect(Object.hasOwn(ordinary, 'operations')).toBe(false);
			expect((await ordinary.application.stop()).successful).toBe(true);
		}

		for (const mode of ['http', 'outbox-worker'] as const) {
			const transport = await boot(mode);

			expect(transport.operations).toBeUndefined();
			expect(Object.hasOwn(transport, 'operations')).toBe(false);
			expect((await transport.application.stop()).successful).toBe(true);
		}
	});
}, 30_000);

redisTest(
	'a queue worker never exposes command operations authority',
	async () => {
		await withCommandFixture(async ({ boot }) => {
			const worker = await boot('worker');

			expect(worker.worker).toBeDefined();
			expect(worker.operations).toBeUndefined();
			expect(Object.hasOwn(worker, 'operations')).toBe(false);
			expect((await worker.application.stop()).successful).toBe(true);
		});
	},
	30_000,
);
