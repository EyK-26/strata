import { expect } from 'bun:test';
import { ok } from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { SQL } from 'bun';

import { postgresUrlOptions } from '../../src/core/database/postgresNative';
import { encryptionKeyring } from '../helpers/encryptionKeyring';
import { createGeneratedSecurityApp } from '../helpers/generatedSecurityApp';
import { postgresAdminTest } from '../helpers/infrastructure';

postgresAdminTest(
	'installed RLS module scopes generated CRUD and requires app authorization',
	async () => {
		const fixture = await createGeneratedSecurityApp('rls', [
			'--frontend=api',
			'--auth=token',
			'--tenancy=rls',
			'--cache=array',
			'--queue=sync',
			'--mail=log',
			'--no-docker',
			'--no-scim',
			'--mfa',
			'--email-verification',
			'--no-metrics',
		]);

		const admin = new SQL(postgresUrlOptions(fixture.migrationUrl));

		const runtime = new SQL(postgresUrlOptions(fixture.runtimeUrl));

		const pepper = 'module-acceptance-only-token-hash-pepper';

		const env = {
			PATH: process.env.PATH,
			HOME: process.env.HOME,
			TMPDIR: process.env.TMPDIR,
			APP_ENV: 'local',
			APP_URL: 'http://127.0.0.1:3000',
			DATABASE_URL: fixture.runtimeUrl,
			APP_DATABASE_URL: fixture.runtimeUrl,
			OPERATIONS_DATABASE_URL: fixture.operationsUrl ?? '',
			MIGRATION_DATABASE_URL: '',
			TOKEN_HASH_PEPPER: pepper,
			FEATURE_MFA: 'true',
			FEATURE_EMAIL_VERIFICATION: 'true',
			KMS_ENCRYPTION_KEYRING: encryptionKeyring(),
			SESSION_SECRET: 'owned-module-session-secret-at-least-32-characters',
			SIGNED_URL_SECRET: 'owned-module-signing-secret-at-least-32-characters',
			TENANCY_DRIVER: 'rls',
			AUTH_DEV_HEADERS: 'false',
			TENANT_DEV_HEADERS: 'true',
			OTEL_SDK_DISABLED: 'true',
		};

		const cli = join(fixture.app, 'node_modules/@getstrata/cli/cli.ts');

		async function run(args: string[], environment = env) {
			const child = Bun.spawn([process.execPath, '--no-env-file', ...args], {
				cwd: fixture.app,
				env: environment,
				stdout: 'pipe',
				stderr: 'pipe',
				timeout: 30000,
				killSignal: 'SIGKILL',
			});

			const [code, stdout, stderr] = await Promise.all([
				child.exited,
				new Response(child.stdout).text(),
				new Response(child.stderr).text(),
			]);

			return { code, output: stdout + stderr };
		}

		async function pass(args: string[], environment = env) {
			const { code, output } = await run(args, environment);

			expect(code, output).toBe(0);
		}

		try {
			const migrateEnv = { ...env, MIGRATION_DATABASE_URL: fixture.migrationUrl };

			await pass([cli, 'migrate'], migrateEnv);
			// The module registers its model and grants its abilities to workspace administrators
			// and owners itself: the model registry, the workspace grants in the auth configuration
			// and the auth composition stay as generated through the whole run.
			const centralFiles = [
				'src/models/register.ts',
				'src/config/auth.ts',
				'src/bootstrap/createApp.ts',
			].map((path) => join(fixture.app, path));

			const central = () => Promise.all(centralFiles.map((path) => readFile(path, 'utf8')));

			const centralBefore = await central();

			await pass([cli, 'make:module', 'Ticket', '--rls']);
			expect(await central()).toEqual(centralBefore);

			await admin`CREATE TABLE module_ticket (marker TEXT NOT NULL)`;
			await admin`INSERT INTO module_ticket VALUES ('existing table')`;
			const collision = await run([cli, 'migrate'], migrateEnv);

			expect(collision.code, collision.output).not.toBe(0);
			// The message names the PostgreSQL reason; the full error stays behind --verbose.
			expect(collision.output).toMatch(
				/Migration \d+_create_ticket failed during up\. PostgreSQL 42P07: relation "module_ticket" already exists\n/,
			);
			expect(collision.output).toContain(
				'Run the command again with --verbose to print the underlying error.',
			);
			expect(collision.output).not.toMatch(/^\s+at /m);
			expect(await admin`SELECT marker FROM module_ticket`).toEqual([{ marker: 'existing table' }]);
			expect(
				await admin`
			SELECT relrowsecurity FROM pg_class WHERE oid = 'module_ticket'::regclass
		`,
			).toEqual([{ relrowsecurity: false }]);
			await admin`DROP TABLE module_ticket`;

			await admin`ALTER FUNCTION app_current_tenant_id() RENAME TO module_fixture_tenant_id`;
			try {
				const failedMigration = await run([cli, 'migrate'], migrateEnv);

				expect(failedMigration.code, failedMigration.output).not.toBe(0);
				expect(failedMigration.output).toMatch(
					/Migration \d+_create_ticket failed during up\. PostgreSQL 42883: function app_current_tenant_id\(\) does not exist\n/,
				);
				expect(failedMigration.output).toContain(
					'Run the command again with --verbose to print the underlying error.',
				);
				expect(failedMigration.output).not.toMatch(/^\s+at /m);
				expect(await admin`SELECT to_regclass('module_ticket') AS table_name`).toEqual([
					{ table_name: null },
				]);
			} finally {
				await admin`ALTER FUNCTION module_fixture_tenant_id() RENAME TO app_current_tenant_id`;
			}

			await pass([cli, 'migrate'], migrateEnv);
			expect(
				await runtime`
			SELECT current_user, rolsuper, rolbypassrls
			FROM pg_roles WHERE rolname = current_user
		`,
			).toEqual([
				{
					current_user: new URL(fixture.runtimeUrl).username,
					rolsuper: false,
					rolbypassrls: false,
				},
			]);
			expect(
				await admin`
			SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE oid = 'module_ticket'::regclass
		`,
			).toEqual([{ relrowsecurity: true, relforcerowsecurity: true }]);
			expect(await admin`SELECT id, slug FROM tenant ORDER BY id`).toEqual([
				{ id: 1, slug: 'default' },
			]);
			expect(await admin`INSERT INTO tenant (slug) VALUES ('second') RETURNING id, slug`).toEqual([
				{ id: 2, slug: 'second' },
			]);

			const abilities = ['list', 'view', 'create', 'update', 'delete'].map(
				(action) => `tickets:${action}`,
			);

			async function issue(
				tenant: number,
				permitted: string[],
				role: 'member' | 'admin' | 'owner',
				platformAdmin = false,
			) {
				const token = crypto.randomUUID();

				const [user] = await admin<{ id: number }[]>`
				INSERT INTO users (name, email, email_lookup, password, tenant_id, is_admin, mfa_enabled, email_verified_at)
				VALUES ('Test user', ${`${token}@example.test`}, ${`${token}@example.test`}, 'unused-password', ${tenant}, ${platformAdmin}, TRUE, NOW())
				RETURNING id
			`;

				ok(user, 'Expected the fixture account to be created');
				const memberships = await admin`
					INSERT INTO workspace_memberships (tenant_id, user_id, role, status)
					VALUES (${tenant}, ${user.id}, ${role}, 'active')
					RETURNING tenant_id, user_id, role, status
				`;

				expect(memberships).toEqual([
					{ tenant_id: tenant, user_id: user.id, role, status: 'active' },
				]);
				const hash = createHmac('sha256', pepper).update(token).digest('hex');

				await admin`
				INSERT INTO api_tokens (user_id, tenant_id, name, token_hash, abilities, expires_at)
				VALUES (${user.id}, ${tenant}, 'module test', ${hash}, ${JSON.stringify(permitted)}, NOW() + INTERVAL '1 hour')
			`;

				return token;
			}

			const firstToken = await issue(1, abilities, 'admin');

			const secondToken = await issue(2, abilities, 'admin');

			const ungrantedToken = await issue(1, [], 'admin');

			// A platform administrator whose token overclaims ticket scopes is
			// still an ordinary workspace member. The generated module grants its
			// abilities to assured workspace administrators and owners only,
			// independent of the platform flag.
			const excessiveToken = await issue(1, abilities, 'member', true);

			const memberToken = await issue(1, abilities, 'member');

			const ownerToken = await issue(1, abilities, 'owner');

			const probe = join(fixture.app, 'src/rlsModuleProbe.ts');

			await writeFile(
				probe,
				await readFile(
					new URL('../fixtures/generated-rls-module.ts.template', import.meta.url),
					'utf8',
				),
			);
			await pass(['run', 'check']);
			const [blocked] = await admin<{ id: number }[]>`
			INSERT INTO module_ticket (tenant_id, name) VALUES (1, 'Protected') RETURNING id
		`;

			ok(blocked);
			await pass([
				'src/rlsModuleProbe.ts',
				'default',
				firstToken,
				secondToken,
				ungrantedToken,
				String(blocked.id),
				excessiveToken,
				memberToken,
				ownerToken,
			]);
			expect(await admin`SELECT name FROM module_ticket WHERE id = ${blocked.id}`).toEqual([
				{ name: 'Protected' },
			]);
			await admin`DELETE FROM module_ticket WHERE id = ${blocked.id}`;
			await writeFile(
				join(fixture.app, 'src/modules/ticket/policies/TicketPolicy.ts'),
				`import { Policy } from '@getstrata/core/auth/policy';
export class TicketPolicy extends Policy {
	override viewAny() { return true; }
	override view() { return true; }
	override create() { return true; }
	override update() { return true; }
	override delete() { return true; }
}
`,
			);
			await pass([
				'src/rlsModuleProbe.ts',
				'authorized',
				firstToken,
				secondToken,
				ungrantedToken,
				'',
				excessiveToken,
				memberToken,
				ownerToken,
			]);
			expect(await admin`SELECT tenant_id, name FROM module_ticket ORDER BY tenant_id`).toEqual([
				{ tenant_id: 2, name: 'Second' },
			]);
			await expect(
				runtime.begin(async (tx) => {
					await tx`SELECT set_config('app.tenant_id', '1', true)`;
					await tx`INSERT INTO module_ticket (tenant_id, name) VALUES (2, 'Outside scope')`;
				}),
			).rejects.toThrow('row-level security');
			const populatedRollback = await run([cli, 'migrate:rollback'], migrateEnv);

			expect(populatedRollback.code, populatedRollback.output).not.toBe(0);
			expect(populatedRollback.output).toMatch(
				/Migration \d+_create_ticket failed during down\. PostgreSQL P0001: Cannot roll back module_ticket while it contains data\.\n/,
			);
			expect(populatedRollback.output).toContain(
				'Run the command again with --verbose to print the underlying error.',
			);
			expect(populatedRollback.output).not.toMatch(/^\s+at /m);
			expect(await admin`SELECT tenant_id, name FROM module_ticket`).toEqual([
				{ tenant_id: 2, name: 'Second' },
			]);
			await admin`DELETE FROM module_ticket WHERE tenant_id = 2`;
			await pass([cli, 'migrate:rollback'], migrateEnv);
			expect(
				await admin`
			SELECT to_regclass('module_ticket') AS module_table, to_regclass('tenant')::text AS tenant_table
		`,
			).toEqual([{ module_table: null, tenant_table: 'tenant' }]);

			await pass([
				cli,
				'make:model',
				'Warehouse/Stock',
				'-m',
				'--key-type=string',
				'--primary-key=sku',
			]);
			await pass([
				cli,
				'make:controller',
				'Inventory/StockController',
				'--resource',
				'--model',
				'Warehouse/Stock',
			]);
			const stockModule = join(fixture.app, 'src/modules/standalone-stock');

			await mkdir(stockModule, { recursive: true });
			await writeFile(
				join(stockModule, 'index.ts'),
				`import type { AppModule, BusinessRequestPorts } from '@getstrata/bootstrap/contracts';
import { definePolicies, Policy, routePolicy, recordPolicy } from '@getstrata/core/auth/policy';
import { SaveStockRequest, StockController } from '../../http/controllers/Inventory/StockController.ts';
import { WarehouseStock } from '../../models/Warehouse/Stock.ts';

class StockPolicy extends Policy {
  override viewAny() { return true; }
  override create() { return true; }
  override view() { return true; }
  override update() { return true; }
  override delete() { return true; }
}
const policies = definePolicies({ stock: new StockPolicy() });
const controller = new StockController();
const find = (sku: string, _request: Request, { database }: BusinessRequestPorts) =>
  database.model(WarehouseStock).find(sku);

export default {
  name: 'standalone-stock',
  models: [WarehouseStock],
  policies,
  routes({ kernel, apiPrefix }) {
    const path = apiPrefix + '/warehouse-stock';
    return {
      [path]: {
        GET: kernel.route(controller.index, { auth: 'required', ability: 'tickets:list', policy: routePolicy(policies, 'stock', 'viewAny') }),
        POST: kernel.route(controller.store, { auth: 'required', ability: 'tickets:create', policy: routePolicy(policies, 'stock', 'create'), openApi: { body: SaveStockRequest } }),
      },
      [path + '/:sku']: {
        GET: kernel.bindModelByKey('sku', find, { ...recordPolicy(policies, 'stock', 'view'), etag: true }, controller.show, { auth: 'required', ability: 'tickets:view' }),
        PATCH: kernel.bindModelByKey('sku', find, recordPolicy(policies, 'stock', 'update'), controller.update, { auth: 'required', ability: 'tickets:update', openApi: { body: SaveStockRequest } }),
        DELETE: kernel.bindModelByKey('sku', find, recordPolicy(policies, 'stock', 'delete'), controller.destroy, { auth: 'required', ability: 'tickets:delete' }),
      },
    };
  },
} satisfies AppModule;
`,
			);
			await pass([cli, 'migrate'], migrateEnv);
			await pass([
				'src/rlsModuleProbe.ts',
				'standalone',
				firstToken,
				secondToken,
				ungrantedToken,
				'',
				excessiveToken,
				memberToken,
				ownerToken,
			]);
			expect(await admin`SELECT tenant_id, name FROM warehouse_stocks ORDER BY tenant_id`).toEqual([
				{ tenant_id: 2, name: 'Other stock' },
			]);
			await pass([cli, 'make:module', 'Form', '--rls']);
			await pass([cli, 'make:module', 'Not Found Error', '--rls']);
			await pass(['run', 'check']);
			expect(await central()).toEqual(centralBefore);
		} finally {
			try {
				await Promise.all([admin.close(), runtime.close()]);
			} finally {
				await fixture.close();
			}
		}
	},
	150000,
);
