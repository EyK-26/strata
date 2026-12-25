import { expect, test } from 'bun:test';
import { createHmac } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { composeDefinition } from '../../src/bootstrap/application/compose';
import { defineAuth } from '../../src/bootstrap/auth/accounts';
import type { StripeWebhookEvent } from '../../src/bootstrap/integrations/billing';
import { quoteSqlIdentifier, quoteSqlLiteral } from '../../src/core/tenant/postgresAppRole';
import { User } from '../helpers/definedUser';
import { encryptionKeyring } from '../helpers/encryptionKeyring';
import { withPostgresProvisioningFixture } from '../helpers/postgresProvisioningFixture';

const secret = 'whsec_billing_routes_test';

const PATH = '/billing/webhooks/stripe';

function delivery(id: string, customer: string, status: string, created: number) {
	const body = JSON.stringify({
		id,
		type: 'customer.subscription.updated',
		created,
		data: { object: { id: 'sub_1', customer, status } },
	});

	const timestamp = Math.floor(Date.now() / 1000);

	const signature = createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex');

	return {
		method: 'POST',
		body,
		headers: {
			'content-type': 'application/json',
			'stripe-signature': `t=${timestamp},v1=${signature}`,
		},
	};
}

test(
	'billing applies each signed event once in its customer workspace and runs onEvent with it',
	() =>
		withPostgresProvisioningFixture(async (fixture) => {
			const root = await mkdtemp(join(tmpdir(), 'strata-billing-routes-'));

			const operationsRole = fixture.ownerRole.replace('strata_perm_owner_', 'strata_billing_ops_');

			const framework = (file: string) =>
				JSON.stringify(resolve(import.meta.dir, '../../src/bootstrap', file));

			await writeFile(
				join(root, '0001_account_schema.ts'),
				`import { createAccountSchemaMigration } from ${framework('auth/accountSchema.ts')};\n` +
					`export default createAccountSchemaMigration('0001_account_schema', { rls: true });\n`,
			);
			await writeFile(
				join(root, '0004_billing_schema.ts'),
				`import { createBillingSchemaMigration } from ${framework('integrations/schema.ts')};\n` +
					`export default createBillingSchemaMigration('0004_billing_schema', { rls: true });\n`,
			);

			const environment = {
				APP_ENV: 'test',
				APP_URL: 'http://localhost',
				APP_DATABASE_URL: fixture.connectionUrl(fixture.runtimeRole),
				DATABASE_URL: fixture.connectionUrl(fixture.runtimeRole),
				MIGRATION_DATABASE_URL: fixture.connectionUrl(
					decodeURIComponent(new URL(process.env.MIGRATION_DATABASE_URL ?? '').username),
				),
				OPERATIONS_DATABASE_URL: fixture.connectionUrl(operationsRole),
				CACHE_DRIVER: 'array',
				QUEUE_DRIVER: 'sync',
				MAIL_DRIVER: 'log',
				OTEL_SDK_DISABLED: 'true',
				SESSION_SECRET: 'billing-routes-session-secret-of-sufficient-length',
				SIGNED_URL_SECRET: 'billing-routes-signing-secret-of-sufficient-length',
				TOKEN_HASH_PEPPER: 'billing-routes-token-pepper-of-sufficient-length',
				KMS_ENCRYPTION_KEYRING: encryptionKeyring(),
				STRIPE_WEBHOOK_SECRET: secret,
			};

			const seen: string[] = [];

			let failNext = false;

			const provisioned: string[][] = [];

			const open = async (billing: unknown) => {
				const app = composeDefinition({
					root,
					frontend: 'api',
					tenancy: 'rls',
					database: () => ({ url: environment.APP_DATABASE_URL }),
					migrations: { directory: '.' },
					billing,
					ensureDatabase: async ({ runtimeGrants = {} }: { runtimeGrants?: object }) => {
						provisioned.push(Object.keys(runtimeGrants));
					},
					routes: () => ({}),
					auth: defineAuth({ model: User, guards: ['session', 'api'] } as never),
				} as never);

				await app.migrations.migrate(environment);

				return app.boot({
					mode: 'http',
					environment,
					migrate: false,
					server: { port: 0, native: { hostname: '127.0.0.1' } },
				});
			};

			try {
				await fixture.admin.unsafe(
					`CREATE ROLE ${quoteSqlIdentifier(operationsRole)} LOGIN PASSWORD ${quoteSqlLiteral(fixture.password)} NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOINHERIT BYPASSRLS`,
				);
				fixture.ownRole(operationsRole);

				const server = await open({
					onEvent: async (event: StripeWebhookEvent, { database, established }: never) => {
						const ports = { database, established } as unknown as {
							database: { execute(query: object): Promise<unknown> };
							established: { tenant: { id: number } };
						};

						await ports.database.execute({
							text: "UPDATE subscription SET plan = 'pro' WHERE tenant_id = $1",
							params: [ports.established.tenant.id],
						});
						seen.push(event.id);

						if (failNext) {
							failNext = false;
							throw new Error('entitlement update failed');
						}
					},
				});

				const post = (init: object) => fetch(new URL(PATH, server.server.url), init);

				const stored = () =>
					fixture.admin.unsafe('SELECT tenant_id, status, plan FROM subscription');

				try {
					// Provisioning and migrate get the narrow grants of the tables billing owns.
					expect(provisioned[0]).toContain('subscription');

					const [privileges] = await fixture.admin.unsafe(
						`SELECT has_table_privilege('${fixture.runtimeRole}', 'stripe_webhook_event', 'SELECT') AS read,
							has_table_privilege('${fixture.runtimeRole}', 'stripe_webhook_event', 'INSERT') AS written`,
					);

					expect(privileges).toEqual({ read: false, written: true });
					await fixture.admin.unsafe(
						"INSERT INTO tenant (id, slug) VALUES (2, 'second') ON CONFLICT DO NOTHING",
					);
					await fixture.admin.unsafe(
						"INSERT INTO stripe_customer_workspace (tenant_id, stripe_customer_id) VALUES (2, 'cus_known')",
					);

					const unsigned = delivery('evt_1', 'cus_known', 'active', 100);

					unsigned.headers['stripe-signature'] = 't=1,v1=00';
					expect((await post(unsigned)).status).toBe(401);
					expect((await post(delivery('evt_1', 'cus_other', 'active', 100))).status).toBe(409);

					failNext = true;
					expect((await post(delivery('evt_1', 'cus_known', 'active', 100))).status).toBe(500);
					expect(await stored()).toEqual([]);

					const first = await post(delivery('evt_1', 'cus_known', 'active', 100));

					expect(await first.json()).toMatchObject({ received: true, duplicate: false });

					const again = await post(delivery('evt_1', 'cus_known', 'active', 100));

					expect(await again.json()).toMatchObject({ received: true, duplicate: true });
					expect(seen).toEqual(['evt_1', 'evt_1']);
					expect(await stored()).toEqual([{ tenant_id: 2, status: 'active', plan: 'pro' }]);

					const read = await fetch(new URL('/api/v1/billing/subscription', server.server.url));

					// Nobody is signed in.
					expect(read.status).toBe(403);
				} finally {
					await server.application.stop();
				}

				const off = await open(false);

				try {
					const response = await fetch(new URL(PATH, off.server.url), {
						...delivery('evt_2', 'cus_known', 'active', 200),
					});

					expect(response.status).toBe(404);
				} finally {
					await off.application.stop();
				}
			} finally {
				await rm(root, { force: true, recursive: true });
			}
		}),
	60_000,
);
