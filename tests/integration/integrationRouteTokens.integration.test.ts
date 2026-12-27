import { expect, test } from 'bun:test';
import { createHmac } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { composeApplication } from '../../src/bootstrap/application/compose';
import { defineApplication } from '../../src/bootstrap/application/definition';
import { defineAuth } from '../../src/bootstrap/auth/accounts';
import { createMfaSecretCodec } from '../../src/core/crypto/mfaSecret';
import { defineModel, field } from '../../src/core/database/modelAuthoring';
import { generateTotp, generateTotpSecret } from '../../src/core/security/totp';
import { quoteSqlIdentifier, quoteSqlLiteral } from '../../src/core/tenant/postgresAppRole';
import { encryptionKeyring } from '../helpers/encryptionKeyring';
import { withPostgresProvisioningFixture } from '../helpers/postgresProvisioningFixture';

const password = 'Integration-Tokens!1';

const stripeSecret = 'whsec_integration_tokens_test';

const framework = (file: string) =>
	JSON.stringify(resolve(import.meta.dir, '../../src/bootstrap', file));

/** The users model of a generated application; `tenant_id` is there with workspaces. */
function users(rls: boolean) {
	return class User extends defineModel({
		table: 'users',
		fields: {
			id: field.number(),
			name: field.string(),
			email: field.string(),
			email_lookup: field.string(),
			password: field.string(),
			is_admin: field.boolean(),
			is_active: field.boolean(),
			auth_version: field.number(),
			...(rls ? { tenant_id: field.number() } : {}),
			mfa_secret: field.nullable(field.string()),
			mfa_enabled: field.boolean(),
			mfa_recovery_codes: field.nullable(field.string()),
			mfa_last_totp_step: field.nullable(field.string()),
			session_valid_after: field.nullable(field.timestamp()),
			email_verified_at: field.nullable(field.timestamp()),
			created_at: field.timestamp(),
			updated_at: field.timestamp(),
		},
		defaultOrderBy: { column: 'id', direction: 'ASC' },
	}) {
		static $fillable = ['name'] as const;
		static $timestamps = false;
	};
}

/** Billing and webhooks serve API tokens: the only credential an API-only application has. */
test.each(['none', 'rls'] as const)(
	'billing and webhook routes admit tokens by ability with tenancy %s',
	(tenancy) =>
		withPostgresProvisioningFixture(async (fixture) => {
			const root = await mkdtemp(join(tmpdir(), 'strata-integration-tokens-'));

			const rls = tenancy === 'rls';

			const operationsRole = fixture.ownerRole.replace('strata_perm_owner_', 'strata_tokens_ops_');

			const migration = (file: string, factory: string, from: string) =>
				Bun.write(
					join(root, `src/db/migrations/${file}.ts`),
					`import { ${factory} } from ${framework(from)};\n` +
						`export default ${factory}('${file}', { rls: ${rls} });\n`,
				);

			await migration(
				'0001_account_schema',
				'createAccountSchemaMigration',
				'auth/accountSchema.ts',
			);
			await migration(
				'0004_billing_schema',
				'createBillingSchemaMigration',
				'integrations/schema.ts',
			);
			await migration(
				'0005_webhooks_schema',
				'createWebhooksSchemaMigration',
				'integrations/schema.ts',
			);

			const environment = {
				APP_ENV: 'test',
				APP_URL: 'http://localhost',
				APP_DATABASE_URL: fixture.connectionUrl(fixture.runtimeRole),
				DATABASE_URL: fixture.connectionUrl(fixture.runtimeRole),
				MIGRATION_DATABASE_URL: fixture.connectionUrl(
					decodeURIComponent(new URL(process.env.MIGRATION_DATABASE_URL ?? '').username),
				),
				...(rls ? { OPERATIONS_DATABASE_URL: fixture.connectionUrl(operationsRole) } : {}),
				CACHE_DRIVER: 'array',
				QUEUE_DRIVER: 'sync',
				MAIL_DRIVER: 'log',
				OTEL_SDK_DISABLED: 'true',
				SESSION_SECRET: 'integration-tokens-session-secret-of-sufficient-length',
				SIGNED_URL_SECRET: 'integration-tokens-signing-secret-of-sufficient-length',
				TOKEN_HASH_PEPPER: 'integration-tokens-pepper-of-sufficient-length',
				KMS_ENCRYPTION_KEYRING: encryptionKeyring(),
				STRIPE_WEBHOOK_SECRET: stripeSecret,
				WEBHOOK_ALLOW_PRIVATE: 'true',
			};

			let received = 0;

			const receiver = Bun.serve({
				hostname: '127.0.0.1',
				port: 0,
				fetch: () => {
					received += 1;

					return new Response();
				},
			});

			try {
				if (rls) {
					await fixture.admin.unsafe(
						`CREATE ROLE ${quoteSqlIdentifier(operationsRole)} LOGIN PASSWORD ${quoteSqlLiteral(fixture.password)} NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOINHERIT BYPASSRLS`,
					);
					fixture.ownRole(operationsRole);
				}

				const define = (billing: boolean) =>
					composeApplication(
						defineApplication({
							name: 'test',
							...(rls ? { tenancy: 'rls' as const } : {}),
							billing,
							webhooks: true,
							auth: defineAuth({
								model: users(rls),
								guards: ['api'],
								registration: true,
								emailVerification: false,
								...(rls
									? {
											workspaceGrants: {
												owner: ['workspace:manage'],
												admin: ['workspace:manage'],
												member: [],
											},
										}
									: {}),
							} as never),
						}),
						{ root },
					);

				const app = define(true);

				await app.migrations.migrate(environment);

				if (rls) {
					await fixture.admin.unsafe(
						"INSERT INTO tenant (id, slug) VALUES (1, 'default') ON CONFLICT DO NOTHING",
					);
				}

				const server = await app.boot({
					mode: 'http',
					environment,
					migrate: false,
					server: { port: 0, native: { hostname: '127.0.0.1' } },
				});

				try {
					const call = async (
						path: string,
						{
							token,
							body,
							type = 'application/json',
							method = body ? 'POST' : 'GET',
						}: Record<string, string> = {},
					) => {
						const response = await fetch(new URL(path, server.server.url), {
							method,
							body,
							headers: {
								accept: 'application/json',
								'content-type': type,
								...(token ? { authorization: `Bearer ${token}` } : {}),
							},
						});

						return { status: response.status, text: await response.text() };
					};

					const secret = generateTotpSecret();

					const register = async (email: string, role: 'admin' | 'member') => {
						const created = await call('/api/v1/auth/register', {
							body: JSON.stringify({ name: role, email, password }),
						});

						expect(created).toMatchObject({ status: 201 });

						const [account] = await fixture.admin.unsafe(
							'SELECT id FROM users ORDER BY id DESC LIMIT 1',
						);

						// Workspace managers are verified accounts with a second factor.
						await fixture.admin.unsafe(
							`UPDATE users SET is_admin = ${!rls && role === 'admin'}, email_verified_at = NOW() WHERE id = ${account.id}`,
						);

						// Managers have a second factor.
						await fixture.admin.unsafe(
							'UPDATE users SET mfa_enabled = TRUE, mfa_secret = $1 WHERE id = $2',
							[createMfaSecretCodec(environment).protectMfaSecret(secret), account.id],
						);

						if (rls) {
							await fixture.admin.unsafe(
								`INSERT INTO workspace_memberships (tenant_id, user_id, role, status) VALUES (1, ${account.id}, '${role}', 'active')
									ON CONFLICT (tenant_id, user_id) DO UPDATE SET role = EXCLUDED.role, status = 'active'`,
							);
						}
					};

					const issue = async (email: string, abilities: string[]) => {
						// Each code signs in once.
						await fixture.admin.unsafe('UPDATE users SET mfa_last_totp_step = NULL');

						const issued = await call('/api/v1/auth/login', {
							body: JSON.stringify({
								email,
								password,
								abilities,
								mfa_code: generateTotp(secret),
							}),
						});

						return { ...issued, token: String(JSON.parse(issued.text).token ?? '') };
					};

					await register('admin@example.test', 'admin');
					await register('member@example.test', 'member');

					const manage = rls ? ['workspace:manage'] : [];

					const admin = await issue('admin@example.test', [
						...manage,
						'billing:read',
						'webhooks:read',
						'webhooks:write',
					]);

					const reader = await issue('admin@example.test', [...manage, 'webhooks:read']);

					const bare = await issue('admin@example.test', [...manage, 'profile:read']);

					const member = await issue('member@example.test', ['billing:read']);

					for (const issued of [admin, reader, bare, member]) {
						expect(issued).toMatchObject({ status: 200 });
					}

					// A member holds no webhook ability to put in a token.
					expect((await issue('member@example.test', ['webhooks:read'])).status).toBe(422);

					const subscription = '/api/v1/billing/subscription';

					const list = '/api/v1/webhooks';

					const remove = { method: 'DELETE' };

					const statuses = async (token: string) => [
						(await call(subscription, { token })).status,
						(await call(list, { token })).status,
						// No such subscription: the answer past admission.
						(await call(`${list}/999`, { token, ...remove })).status,
					];

					expect(await statuses(admin.token)).toEqual([200, 200, 404]);
					expect(await statuses(reader.token)).toEqual([403, 200, 403]);
					expect(await statuses(bare.token)).toEqual([403, 403, 403]);
					expect(await statuses(member.token)).toEqual([200, 403, 403]);

					const { token } = admin;

					const created = await call(list, {
						token,
						body: JSON.stringify({ url: receiver.url.href, events: '*' }),
					});

					expect(created).toMatchObject({ status: 201 });
					expect((await call(list, { token, body: '{' })).status).toBe(400);
					expect((await call(list, { token, body: '{}', type: 'text/plain' })).status).toBe(415);

					const one = `${list}/${JSON.parse(created.text).id}`;

					expect((await call(`${list}?after=2147483647`, { token })).text).toBe('[]');
					expect((await call(`${one}/test`, { token, method: 'POST' })).status).toBe(202);
					expect(received).toBe(1);
					expect(JSON.parse((await call(`${one}/deliveries`, { token })).text)).toHaveLength(1);
					expect((await call(`${list}/0`, { token, ...remove })).status).toBe(400);
					expect((await call(one, { token, ...remove })).status).toBe(204);

					if (!rls) {
						await fixture.admin.unsafe(
							`INSERT INTO stripe_customer (stripe_customer_id, user_id) SELECT 'cus_1', min(id) FROM users`,
						);

						const send = async (type: string) => {
							const body = JSON.stringify({
								id: `evt_${type.replaceAll(/[^a-z]/gu, '')}`,
								type,
								created: 100,
								data: { object: { id: 'sub_1', customer: 'cus_1', status: 'active' } },
							});

							const timestamp = Math.floor(Date.now() / 1000);

							const signature = createHmac('sha256', stripeSecret)
								.update(`${timestamp}.${body}`)
								.digest('hex');

							const response = await fetch(new URL('/billing/webhooks/stripe', server.server.url), {
								method: 'POST',
								body,
								headers: {
									'content-type': 'application/json',
									'stripe-signature': `t=${timestamp},v1=${signature}`,
								},
							});

							return response.json();
						};

						expect(await send('invoice.paid')).toEqual({ received: true, ignored: true });
						expect(await send('customer.subscription.updated')).toMatchObject({
							duplicate: false,
						});
						expect(JSON.parse((await call(subscription, { token })).text)).toMatchObject({
							status: 'active',
							stripeSubscriptionId: 'sub_1',
						});
					}
				} finally {
					await server.application.stop();
				}

				// Each integration serves its routes without the other.
				const webhooksOnly = await define(false).boot({
					mode: 'http',
					environment,
					migrate: false,
					server: { port: 0, native: { hostname: '127.0.0.1' } },
				});

				try {
					const status = async (path: string, method: string) =>
						(await fetch(new URL(path, webhooksOnly.server.url), { method })).status;

					expect(await status('/billing/webhooks/stripe', 'POST')).toBe(404);
					expect(await status('/api/v1/webhooks', 'GET')).toBe(401);
				} finally {
					await webhooksOnly.application.stop();
				}
			} finally {
				await receiver.stop(true);
				await rm(root, { force: true, recursive: true });
			}
		}),
	60_000,
);
