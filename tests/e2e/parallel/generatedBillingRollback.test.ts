// A generated application, installed from the published package, whose billing migration arrives
// in a later batch: rolling that batch back and applying it again leaves everything else alone.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { SQL } from 'bun';

import { collectSpawnOutput } from '../../../scripts/bun-test-output';
import { bootGeneratedApp } from '../../../scripts/generated-app';
import { encryptionKeyring } from '../../helpers/encryptionKeyring';
import { createGeneratedSecurityApp } from '../../helpers/generatedSecurityApp';

const WEBHOOK_ROUTES = [
	'DELETE /api/v1/webhooks/:id',
	'GET /api/v1/webhooks',
	'GET /api/v1/webhooks/:id/deliveries',
	'POST /api/v1/webhooks',
	'POST /api/v1/webhooks/:id/test',
];

for (const tenancy of ['none', 'rls'] as const) {
	for (const webhooks of [false, true]) {
		describe(`billing added later with tenancy ${tenancy}, webhooks ${webhooks}`, () => {
			const migration = `${webhooks ? '0005' : '0004'}_billing_schema`;

			let fixture: Awaited<ReturnType<typeof createGeneratedSecurityApp>>;

			let environment: Record<string, string>;

			async function strata(args: string[], admin = true): Promise<string> {
				const child = Bun.spawn(
					[process.execPath, join(fixture.app, 'node_modules/.bin/strata'), ...args],
					{
						cwd: fixture.app,
						// An empty migration URL also keeps the development preload from filling one in.
						env: {
							...environment,
							MIGRATION_DATABASE_URL: admin ? fixture.migrationUrl : '',
						},
						stdout: 'pipe',
						stderr: 'pipe',
					},
				);

				const { output, exitCode } = await collectSpawnOutput(child);

				expect(exitCode, output).toBe(0);

				return output;
			}

			async function asOwner<T>(work: (sql: SQL) => Promise<T>): Promise<T> {
				const sql = new SQL(fixture.migrationUrl, { max: 1 });

				try {
					return await work(sql);
				} finally {
					await sql.close();
				}
			}

			/** What the application reads over its own connections: the rows too, where the tables are. */
			async function readByApplication(present: boolean) {
				const app = await bootGeneratedApp(fixture.app, {
					environment: { ...environment, MIGRATION_DATABASE_URL: '' },
				});

				try {
					const invoke = tenancy === 'rls' ? app.operations : app.invoke;

					expect(invoke).toBeDefined();

					const read = <Row>(through: NonNullable<typeof invoke>, text: string) =>
						through(
							{ kind: 'command', actor: { kind: 'system', policy: 'fixture.billing' } },
							({ database }) => database.execute<Row>({ text, params: [] }),
						);

					const role = 'SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user';

					expect(await read(app.invoke, role)).toEqual([{ rolsuper: false, rolbypassrls: false }]);

					if (invoke && tenancy === 'rls') {
						expect(await read(invoke, role)).toEqual([{ rolsuper: false, rolbypassrls: true }]);
					}

					const [tables] = await read<{ subscription: boolean; events: boolean }>(
						invoke ?? app.invoke,
						`SELECT to_regclass('subscription') IS NOT NULL AS subscription,
							to_regclass('stripe_webhook_event') IS NOT NULL AS events`,
					);

					if (!present) {
						return tables;
					}

					const [rows] = await read<{ subscriptions: number; events: number }>(
						invoke ?? app.invoke,
						`SELECT (SELECT count(*)::int FROM subscription) AS subscriptions,
							(SELECT count(*)::int FROM stripe_webhook_event) AS events`,
					);

					return { ...tables, ...rows };
				} finally {
					await app.application.stop({ reason: 'billing tables read' });
				}
			}

			async function expectUnrelatedDataKept() {
				if (tenancy === 'none') {
					return;
				}

				expect(
					await asOwner((sql) =>
						sql`SELECT slug, unrelated_marker FROM tenant WHERE id = 1`.then((r) => [...r]),
					),
				).toEqual([{ slug: 'default', unrelated_marker: 'preserve-me' }]);
			}

			async function expectBillingTables(present: boolean) {
				expect(await readByApplication(present)).toEqual({
					subscription: present,
					events: present,
					...(present ? { subscriptions: 0, events: 0 } : {}),
				});
				await expectUnrelatedDataKept();
			}

			beforeAll(async () => {
				fixture = await createGeneratedSecurityApp(tenancy, [
					'--frontend=react',
					`--tenancy=${tenancy}`,
					'--billing',
					...(webhooks ? ['--webhooks'] : []),
					'--cache=array',
					'--queue=sync',
					'--mail=log',
				]);
				environment = {
					PATH: process.env.PATH ?? '',
					HOME: process.env.HOME ?? '',
					APP_ENV: 'local',
					KMS_ENCRYPTION_KEYRING: encryptionKeyring(),
					DATABASE_URL: fixture.runtimeUrl,
					APP_DATABASE_URL: fixture.runtimeUrl,
					OPERATIONS_DATABASE_URL: fixture.operationsUrl ?? '',
					SESSION_SECRET: crypto.randomUUID() + crypto.randomUUID(),
					TENANCY_DRIVER: tenancy,
					OTEL_SDK_DISABLED: 'true',
				};
				await writeFile(
					join(fixture.app, '.env'),
					(await readFile(join(fixture.app, '.env.example'), 'utf8')).replace(
						/^MIGRATION_DATABASE_URL=.*$/gm,
						'MIGRATION_DATABASE_URL=',
					),
				);

				const file = join(fixture.app, `src/db/migrations/${migration}.ts`);

				const held = join(fixture.app, 'pending-billing.ts');

				await rename(file, held);
				await strata(['migrate']);

				if (tenancy === 'rls') {
					await asOwner(async (sql) => {
						await sql`ALTER TABLE tenant ADD COLUMN unrelated_marker text`;
						await sql`UPDATE tenant SET unrelated_marker = 'preserve-me' WHERE id = 1`;
					});
				}

				await rename(held, file);
				await strata(['migrate']);
			});

			afterAll(async () => {
				await fixture?.close();
			});

			test('the later batch adds the billing tables beside the existing data', async () => {
				await expectBillingTables(true);
			});

			test('the webhook routes need a signed-in account that manages them', async () => {
				const routes: Array<{
					method: string;
					path: string;
					middleware: string[];
					implicitHead: boolean;
				}> = JSON.parse(
					await strata(['route:list', '--path', '/api/v1/webhooks', '--json'], false),
				);

				const listed = routes.filter((route) => !route.implicitHead);

				expect(listed.map((route) => `${route.method} ${route.path}`).sort()).toEqual(
					webhooks ? WEBHOOK_ROUTES : [],
				);

				for (const route of listed) {
					expect(route.middleware).toContain('authenticated');
					expect(route.middleware).toContain(
						tenancy === 'rls' ? 'ability:workspace:manage' : 'admin',
					);
				}
			});

			test('rolling the batch back removes the billing tables only, and migrating restores them', async () => {
				// Twice: a restored schema rolls back like the first one did.
				for (let cycle = 0; cycle < 2; cycle++) {
					expect(await strata(['migrate:rollback'])).toContain(migration);
					await expectBillingTables(false);
					await strata(['migrate']);
					await expectBillingTables(true);
					await strata(['migrate']);
				}
			});
		});
	}
}
