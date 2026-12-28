import { expect } from 'bun:test';
import { mkdir, mkdtemp, readFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { SQL } from 'bun';

import { decide } from '../../packages/create-strata/src/decisions.ts';
import { parseFlags } from '../../packages/create-strata/src/flags.ts';
import { generateProject, resolveTemplateRoot } from '../../packages/create-strata/src/generate';
import { createAccountSchemaMigration } from '../../src/bootstrap/auth/accountSchema';
import {
	BILLING_RUNTIME_GRANTS,
	createBillingSchemaMigration,
	createWebhooksSchemaMigration,
	WEBHOOK_RUNTIME_GRANTS,
} from '../../src/bootstrap/integrations/schema';
import { ensureLocalPostgresOperationsRole } from '../../src/bootstrap/postgresOperationsRole';
import { createFrameworkSchemaMigration } from '../../src/core/database/migrations/frameworkSchema';
import { grantPostgresAppRolePrivileges } from '../../src/core/workspace/postgresAppRole';
import { postgresAdminTest } from '../helpers/infrastructure';
import { withPostgresProvisioningFixture } from '../helpers/postgresProvisioningFixture';

const name = 'starter-workspaces';

async function migrateStarter(sql: SQL, workspaces: boolean) {
	const plan = decide(
		parseFlags([
			name,
			'--yes',
			'--frontend=react',
			'--api-tokens',
			...(workspaces ? ['--workspaces'] : []),
			'--saml',
			'--billing',
			'--webhooks',
			'--passkeys',
		]),
	);

	const rls = plan.workspaces;

	const schema = createAccountSchemaMigration('0002_account_schema', { rls });

	const framework = createFrameworkSchemaMigration('0001_framework', { rls });

	await framework.up(sql);
	await schema.up(sql);
	await schema.down(sql);
	await framework.down(sql);
	await framework.up(sql);
	await schema.up(sql);
	await createBillingSchemaMigration('0005_billing_schema', { rls }).up(sql);
	await createWebhooksSchemaMigration('0004_webhooks_schema', { rls }).up(sql);

	return { ...BILLING_RUNTIME_GRANTS, ...WEBHOOK_RUNTIME_GRANTS };
}

postgresAdminTest(
	'generated RLS grants isolate framework tables while preserving runtime work',
	async () => {
		await withPostgresProvisioningFixture(async (f) => {
			const runtimeGrants = await migrateStarter(f.admin, true);

			const database = f.databases[0];

			const operationsRole = f.runtimeRole.replace('_app_', '_ops_');

			const operationsUrl = new URL(process.env.MIGRATION_DATABASE_URL ?? '');

			operationsUrl.pathname = `/${database}`;
			operationsUrl.username = operationsRole;
			operationsUrl.password = f.password;
			f.ownRole(operationsRole);
			await ensureLocalPostgresOperationsRole(
				f.admin,
				{ database, role: operationsRole, password: f.password, url: operationsUrl.href },
				{ APP_ENV: 'local' },
			);
			const operations = f.connection(operationsRole);

			await f.admin.unsafe(`
			CREATE TABLE framework_migrations(name TEXT PRIMARY KEY);
			INSERT INTO framework_migrations VALUES ('0002_account_schema');
			INSERT INTO initial_admin_provisioning(id,email) VALUES (1,'other@example.test');
			GRANT ALL ON ALL TABLES IN SCHEMA public TO ${f.runtimeRole};
			GRANT ALL ON ALL SEQUENCES IN SCHEMA public TO ${f.runtimeRole};
			ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO ${f.runtimeRole};
		`);
			await grantPostgresAppRolePrivileges(f.admin, {
				database,
				role: f.runtimeRole,
				rls: true,
				runtimeGrants,
			});
			// An application table created by a later migration receives no runtime grant.
			await f.admin.unsafe(`
			CREATE TABLE unprotected_workspace_data(workspace_id INT NOT NULL,payload TEXT NOT NULL);
			INSERT INTO unprotected_workspace_data VALUES (2,'private data');
		`);

			await operations.unsafe(`
			INSERT INTO workspaces(id,slug) VALUES(1,'first'),(2,'second');
			INSERT INTO users(id,name,email,email_lookup,password) VALUES(1,'First','first@example.test','first@example.test','fixture'),(2,'Second','second@example.test','second@example.test','fixture');
			INSERT INTO workspace_memberships(workspace_id,user_id,role,status) VALUES(1,1,'member','active'),(2,2,'member','active');
            INSERT INTO failed_job(job_name,job_id,payload,exception) VALUES('private','private-1','{"workspaceId":2}','private failure');
			INSERT INTO stripe_customer(workspace_id,stripe_customer_id) VALUES(1,'cus_first'),(2,'cus_second');
			INSERT INTO stripe_webhook_event(id,event_type,workspace_id,stripe_customer_id) VALUES('other','subscription',2,'cus_second');
			INSERT INTO subscription(id,workspace_id,stripe_customer_id,stripe_subscription_id,status,stripe_event_time) VALUES(1,1,'cus_first','sub_first','active',NOW()),(2,2,'cus_second','sub_second','active',NOW());
			INSERT INTO webhooks(workspace_id,url,events,secret) VALUES(1,'https://hooks.example.test/','*','fixture'),(2,'https://other.example.test/','*','other');
			INSERT INTO audit_log(workspace_id,action,subject_type) VALUES(2,'created','request');
			INSERT INTO sessions(id,user_id) VALUES('workspace-two',2);
			INSERT INTO api_tokens(workspace_id,user_id,name,token_hash) VALUES(2,2,'other','workspace-two-token');
			INSERT INTO auth_one_time_tokens(purpose,user_id,token_hash) VALUES('reset',2,'workspace-two-reset');
			INSERT INTO auth_passkeys(id,user_id,name,public_key,counter,device_type,backed_up) VALUES('other-passkey',2,'other','fixture',0,'singleDevice',false);
			INSERT INTO auth_passkey_challenges(id,user_id,purpose,workspace_id,auth_version,expires_at) VALUES('other-challenge',2,'register',2,0,now());
			INSERT INTO strata_outbox_event(id,name,version,workspace_id,payload,created_at,publication_token) VALUES('other','created',1,2,'private',0,'publication');
			INSERT INTO strata_outbox_delivery(event_id,listener_name,status,max_attempts,available_at) VALUES('other','listener','pending',3,0);
		`);

			const inWorkspace = <T>(work: (sql: Pick<SQL, 'unsafe'>) => Promise<T>) =>
				f.runtime.begin(async (tx) => {
					await tx.unsafe("SET LOCAL app.workspace_id = '1'");

					return work(tx);
				});

			for (const [table, column] of [
				['failed_job', 'job_name'],
				['workspaces', 'slug'],
				['stripe_webhook_event', 'event_type'],
				['initial_admin_provisioning', 'email'],
				['unprotected_workspace_data', 'payload'],
			]) {
				await expect(
					inWorkspace((sql) => sql.unsafe(`SELECT ${column} FROM ${table}`)),
				).rejects.toMatchObject({ errno: '42501' });
				await expect(
					inWorkspace((sql) => sql.unsafe(`UPDATE ${table} SET ${column} = 'runtime value'`)),
				).rejects.toMatchObject({ errno: '42501' });
			}

			await expect(
				inWorkspace((sql) =>
					sql.unsafe(
						"INSERT INTO webhook_deliveries(workspace_id, webhook_id, delivery_id, event, outcome) VALUES(1,2,'other-delivery','updated','delivered')",
					),
				),
			).rejects.toMatchObject({ errno: '23503' });

			await inWorkspace(async (sql) => {
				for (const [table, column, value] of [
					['users', 'id', 2],
					['workspace_memberships', 'workspace_id', 2],
					['sessions', 'id', 'workspace-two'],
					['auth_one_time_tokens', 'token_hash', 'workspace-two-reset'],
					['api_tokens', 'token_hash', 'workspace-two-token'],
					['auth_passkeys', 'id', 'other-passkey'],
					['auth_passkey_challenges', 'user_id', 2],
					['audit_log', 'workspace_id', 2],
					['subscription', 'workspace_id', 2],
					['stripe_customer', 'workspace_id', 2],
					['webhooks', 'workspace_id', 2],
					['strata_outbox_event', 'id', 'other'],
					['strata_outbox_delivery', 'event_id', 'other'],
				]) {
					expect(
						await sql.unsafe(`SELECT ${column} FROM ${table} WHERE ${column} = $1`, [value]),
					).toEqual([]);
				}

				await sql.unsafe(
					"INSERT INTO audit_log (workspace_id,action,subject_type) VALUES (1,'created','request')",
				);
				await sql.unsafe(
					"INSERT INTO strata_outbox_event(id,name,version,workspace_id,payload,created_at,publication_token) VALUES('same','created',1,1,'{}',0,'publication')",
				);
				await sql.unsafe(
					"INSERT INTO strata_outbox_delivery(event_id,listener_name,status,max_attempts,available_at) VALUES('same','listener','pending',3,0)",
				);
				expect(await sql.unsafe('SELECT status FROM strata_outbox_delivery')).toEqual([
					{ status: 'pending' },
				]);
				expect(await sql.unsafe('SELECT stripe_subscription_id FROM subscription')).toEqual([
					{ stripe_subscription_id: 'sub_first' },
				]);
				expect(await sql.unsafe('SELECT name FROM framework_migrations')).toEqual([
					{ name: '0002_account_schema' },
				]);
				expect(await sql.unsafe('SELECT url FROM webhooks')).toEqual([
					{ url: 'https://hooks.example.test/' },
				]);
				await sql.unsafe(
					"INSERT INTO webhook_deliveries(workspace_id, webhook_id, delivery_id, event, outcome) VALUES(1,1,'fixture','updated','delivered')",
				);
				// Stripe idempotency: the runtime records an event id and learns whether it was new,
				// without reading the table (another workspace recorded 'other').
				for (const [id, expected] of [
					['evt_runtime', [{ recorded: 1 }]],
					['evt_runtime', []],
					['other', []],
				] as const) {
					expect(
						await sql.unsafe(
							"INSERT INTO stripe_webhook_event(id,event_type,workspace_id,stripe_customer_id) VALUES($1,'invoice.paid',1,'cus_first') ON CONFLICT DO NOTHING RETURNING 1 AS recorded",
							[id],
						),
					).toEqual([...expected]);
				}

				await sql.unsafe("INSERT INTO auth_saml_assertions(assertion_id) VALUES('verified')");
				await sql.unsafe(
					"DELETE FROM auth_saml_assertions WHERE consumed_at < now() + interval '1 minute'",
				);
				expect(await sql.unsafe("UPDATE users SET name='changed' WHERE id=2 RETURNING id")).toEqual(
					[],
				);
				expect(
					await sql.unsafe("DELETE FROM sessions WHERE id='workspace-two' RETURNING id"),
				).toEqual([]);
				expect(
					await sql.unsafe(
						"DELETE FROM auth_one_time_tokens WHERE token_hash='workspace-two-reset' RETURNING id",
					),
				).toEqual([]);
				expect(
					await sql.unsafe(
						"DELETE FROM api_tokens WHERE token_hash='workspace-two-token' RETURNING id",
					),
				).toEqual([]);
				expect(
					await sql.unsafe("DELETE FROM auth_passkeys WHERE id='other-passkey' RETURNING id"),
				).toEqual([]);
				expect(
					await sql.unsafe('DELETE FROM auth_passkey_challenges WHERE user_id=2 RETURNING user_id'),
				).toEqual([]);
				expect(
					await sql.unsafe(
						"UPDATE workspace_memberships SET status='suspended' WHERE workspace_id=2 RETURNING user_id",
					),
				).toEqual([]);
			});

			for (const query of [
				"INSERT INTO strata_outbox_event(id,name,version,workspace_id,payload,created_at,publication_token) VALUES('foreign','created',1,2,'{}',0,'token')",
				"INSERT INTO strata_outbox_delivery(event_id,listener_name,status,max_attempts,available_at) VALUES('other','different','pending',3,0)",
				"INSERT INTO audit_log(workspace_id,action,subject_type) VALUES(2,'attempt','request')",
			]) {
				await expect(
					inWorkspace((sql) => sql.unsafe(query)),
					query,
				).rejects.toMatchObject({
					errno: '42501',
				});
			}

			expect(
				await inWorkspace((sql) =>
					sql.unsafe("UPDATE subscription SET status='private' WHERE workspace_id=2 RETURNING id"),
				),
			).toEqual([]);
			expect(
				await operations.unsafe('SELECT status FROM subscription WHERE workspace_id=2'),
			).toEqual([{ status: 'active' }]);
			await expect(f.runtime.unsafe("SELECT nextval('failed_job_id_seq')")).rejects.toMatchObject({
				errno: '42501',
			});
			expect(await operations.unsafe('SELECT count(*)::int AS count FROM failed_job')).toEqual([
				{ count: 1 },
			]);
			expect(
				await operations.unsafe('SELECT count(*)::int AS count FROM strata_outbox_delivery'),
			).toEqual([{ count: 2 }]);
			expect(
				await operations.unsafe('SELECT count(*)::int AS count FROM webhook_deliveries'),
			).toEqual([{ count: 1 }]);
		});
	},
);

for (const workspaces of [true, false]) {
	postgresAdminTest(
		`generated credentials belong to an account${workspaces ? ', and with workspaces an API token to a membership' : ''}`,
		async () => {
			await withPostgresProvisioningFixture(async (f) => {
				await migrateStarter(f.admin, workspaces);
				const admin = f.admin;

				const tokenWorkspace = workspaces ? ', workspace_id' : '';

				const tokenValue = workspaces ? ', 1' : '';

				if (workspaces) {
					await admin.unsafe("INSERT INTO workspaces(id,slug) VALUES(1,'one'),(2,'two')");
				}

				for (const query of [
					"INSERT INTO sessions(id,user_id) VALUES('session',1)",
					"INSERT INTO auth_one_time_tokens(purpose,user_id,token_hash) VALUES('reset',1,'hash')",
					`INSERT INTO api_tokens(name,user_id,token_hash${tokenWorkspace}) VALUES('cli',1,'api'${tokenValue})`,
				]) {
					await expect(admin.unsafe(query)).rejects.toMatchObject({ errno: '23503' });
				}

				await admin.unsafe(
					"INSERT INTO users(id,name,email,email_lookup,password) VALUES(1,'One','one@example.test','one@example.test','fixture')",
				);

				if (workspaces) {
					await admin.unsafe(
						"INSERT INTO workspace_memberships(workspace_id,user_id,role,status) VALUES(1,1,'member','active'),(2,1,'member','active')",
					);
					// No workspace 3, and no membership in one that exists.
					await admin.unsafe("INSERT INTO workspaces(id,slug) VALUES(4,'four')");
					for (const workspace of [3, 4]) {
						await expect(
							admin.unsafe(
								`INSERT INTO api_tokens(name,user_id,token_hash,workspace_id) VALUES('none',1,'none',${workspace})`,
							),
						).rejects.toMatchObject({ errno: '23503', constraint: 'token_membership' });
					}

					// A workspace goes with its memberships and tokens, and the account stays.
					await admin.unsafe(`
				INSERT INTO api_tokens(name,user_id,token_hash,workspace_id) VALUES('other',1,'other',2);
				DELETE FROM workspaces WHERE id=2;
			`);
					expect(await admin.unsafe('SELECT workspace_id FROM workspace_memberships')).toEqual([
						{ workspace_id: 1 },
					]);
					expect(await admin.unsafe('SELECT id FROM api_tokens')).toEqual([]);
				}

				await admin.unsafe(`
				INSERT INTO sessions(id,user_id) VALUES('session',1);
				INSERT INTO auth_one_time_tokens(purpose,user_id,token_hash) VALUES('reset',1,'hash');
				INSERT INTO api_tokens(name,user_id,token_hash${tokenWorkspace}) VALUES('cli',1,'api'${tokenValue});
				DELETE FROM users WHERE id=1;
			`);
				for (const table of ['sessions', 'auth_one_time_tokens', 'api_tokens']) {
					expect(await admin.unsafe(`SELECT user_id FROM ${table}`)).toEqual([]);
				}
			});
		},
	);
}

/** Run the migration script shown in one section of the generated README. */
function workspaceMigrationScript(readme: string, heading: string): string {
	const section = readme.split(`\n## ${heading}\n`)[1]?.split('\n## ')[0] ?? '';

	const [script, ...extra] = [...section.matchAll(/^bun run (db:migrate(?::test)?)$/gm)].map(
		(match) => match[1],
	);

	if (!script || extra.length) {
		throw new Error(`Expected one documented migration in ${heading}.`);
	}

	return script;
}

postgresAdminTest(
	'the README of an application with workspaces creates the first one on freshly migrated databases',
	async () => {
		await withPostgresProvisioningFixture(async (f) => {
			const operationsRole = f.runtimeRole.replace('_app_', '_ops_');

			f.ownRole(operationsRole);

			const administrator = new URL(process.env.MIGRATION_DATABASE_URL ?? '');

			const [development, testDatabase] = f.databases;

			const url = (database: string, role = administrator.username) => {
				const target = new URL(administrator);

				target.pathname = `/${database}`;

				if (role !== administrator.username) {
					target.username = role;
					target.password = f.password;
				}

				return target.href;
			};

			const root = await mkdtemp(join(tmpdir(), 'strata-workspace-migrations-'));

			try {
				const app = join(root, 'app');

				generateProject({
					projectName: 'workspace-migrations',
					targetDir: app,
					flags: parseFlags(['workspace-migrations', '--yes', '--frontend=api', '--workspaces']),
					templateRoot: resolveTemplateRoot(),
				});

				const readme = await readFile(join(app, 'README.md'), 'utf8');

				expect(workspaceMigrationScript(readme, 'Run it')).toBe('db:migrate');
				expect(workspaceMigrationScript(readme, 'Test')).toBe('db:migrate:test');

				await symlink(
					join(import.meta.dir, '../../node_modules'),
					join(app, 'node_modules'),
					'dir',
				);

				// Bun links a workspace package's command only if it was built before the install.
				const bin = join(root, 'bin');

				await mkdir(bin);
				await symlink(
					join(import.meta.dir, '../../packages/strata-framework/dist/cli/cli.js'),
					join(bin, 'strata'),
				);

				const environment = {
					PATH: `${bin}:${join(process.execPath, '..')}:${process.env.PATH ?? ''}`,
					APP_ENV: 'local',
					NODE_ENV: 'development',
					DATABASE_URL: url(development, f.runtimeRole),
					APP_DATABASE_URL: url(development, f.runtimeRole),
					MIGRATION_DATABASE_URL: url(development),
					OPERATIONS_DATABASE_URL: url(development, operationsRole),
					TEST_DATABASE_URL: url(testDatabase, f.runtimeRole),
					TEST_MIGRATION_DATABASE_URL: url(testDatabase),
					TEST_OPERATIONS_DATABASE_URL: url(testDatabase, operationsRole),
					PGDATABASE: 'strata_unrelated_database',
					PG_DATABASE: 'strata_unrelated_database',
				};

				const run = async (script: string, overrides: Record<string, string> = {}) => {
					const step = Bun.spawn([process.execPath, 'run', script], {
						cwd: app,
						env: { ...environment, ...overrides },
						stdout: 'pipe',
						stderr: 'pipe',
					});

					const [stdout, stderr, exit] = await Promise.all([
						new Response(step.stdout).text(),
						new Response(step.stderr).text(),
						step.exited,
					]);

					return { exit, stdout, stderr };
				};

				for (const [database, heading] of [
					[development, 'Run it'],
					[testDatabase, 'Test'],
				] as const) {
					const script = workspaceMigrationScript(readme, heading);

					const owner = f.connection(administrator.username, database);

					expect(await owner.unsafe("SELECT to_regclass('public.workspaces') AS relation")).toEqual(
						[{ relation: null }],
					);

					if (database === testDatabase) {
						const refusal = await run(script, {
							TEST_OPERATIONS_DATABASE_URL: environment.OPERATIONS_DATABASE_URL,
						});

						expect(refusal.exit).not.toBe(0);
						expect(refusal.stderr).toContain('Check TEST_OPERATIONS_DATABASE_URL');
						expect(
							await owner.unsafe("SELECT to_regclass('public.workspaces') AS relation"),
						).toEqual([{ relation: null }]);
					}

					expect(await run(script)).toMatchObject({ exit: 0 });
					expect(await run(script)).toMatchObject({ exit: 0, stdout: 'No pending migrations.\n' });
					expect(await owner.unsafe('SELECT id, slug FROM workspaces')).toEqual([
						{ id: 1, slug: 'default' },
					]);
					expect(await owner.unsafe('SELECT id FROM users')).toEqual([]);

					const runtime = f.connection(f.runtimeRole, database);

					await expect(
						runtime.unsafe("INSERT INTO workspaces (slug) VALUES ('runtime')"),
					).rejects.toMatchObject({ errno: '42501' });

					const operations = f.connection(operationsRole, database);

					expect(
						await operations.unsafe(
							"INSERT INTO workspaces (slug) VALUES ('operations') RETURNING id, slug",
						),
					).toEqual([{ id: 2, slug: 'operations' }]);
				}
			} finally {
				await rm(root, { force: true, recursive: true });
			}
		});
	},
);
