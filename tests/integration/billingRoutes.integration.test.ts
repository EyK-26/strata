import { expect, test } from 'bun:test';
import { createHmac } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { SQL } from 'bun';

import { composeApplication } from '../../src/bootstrap/application/compose';
import { defineApplication } from '../../src/bootstrap/application/definition';
import { defineAuth } from '../../src/bootstrap/auth/accounts';
import type { ModuleServices } from '../../src/bootstrap/contracts';
import type { StripeWebhookEvent } from '../../src/bootstrap/integrations/billing';
import { defineJob } from '../../src/bootstrap/jobs';
import { type Context, defineRoutes, post } from '../../src/bootstrap/routes';
import { defineModel, field } from '../../src/core/database/modelAuthoring';
import { quoteSqlIdentifier, quoteSqlLiteral } from '../../src/core/tenant/postgresAppRole';
import { encryptionKeyring } from '../helpers/encryptionKeyring';
import {
	capturePostgresFailure,
	withPostgresProvisioningFixture,
} from '../helpers/postgresProvisioningFixture';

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

interface Link {
	customer: string;
	userId?: number;
}

const linkIn = async (request: Request): Promise<Link> => (await request.json()) as Link;

/** Answers with what the billing service returns to the caller. */
function billingRoutes(LinkJob: ReturnType<typeof defineJob<Link>>) {
	class BillingController {
		constructor(private readonly services: ModuleServices) {}

		async link({ request }: Context) {
			await this.services.billing.linkCustomer((await linkIn(request)).customer);

			return { ok: true };
		}

		async linkJob({ request }: Context) {
			await this.services.queue.dispatch(new LinkJob(), await linkIn(request), { immediate: true });

			return { ok: true };
		}

		async linkThenFail({ request }: Context) {
			await this.services.billing.linkCustomer((await linkIn(request)).customer);
			throw new Error('the request fails after linking');
		}

		async subscription() {
			return Response.json(await this.services.billing.subscription());
		}

		async customer() {
			return { customer: await this.services.billing.customer() };
		}
	}

	const member = { auth: 'required', tokenAbility: 'billing:read', status: 200 } as const;

	const anyone = { csrf: 'exempt', status: 200 } as const;

	return defineRoutes({
		link: post('/link', [BillingController, 'link'], member),
		linkJob: post('/link-job', [BillingController, 'linkJob'], member),
		linkThenFail: post('/link-then-fail', [BillingController, 'linkThenFail'], member),
		mine: post('/mine', [BillingController, 'subscription'], member),
		customer: post('/my-customer', [BillingController, 'customer'], member),
		// Admits an account that is no member, which may not link.
		accountLink: post('/account-link', [BillingController, 'link'], {
			auth: 'account',
			token: 'identity',
			status: 200,
		}),
		// Nobody has to sign in to these.
		anonymousLink: post('/anonymous-link', [BillingController, 'link'], anyone),
		anonymousJob: post('/anonymous-job', [BillingController, 'linkJob'], anyone),
		anonymousRead: post('/anonymous-read', [BillingController, 'subscription'], anyone),
	});
}

const secret = 'whsec_billing_routes_test';

const PATH = '/billing/webhooks/stripe';

const password = 'Billing-owner-password-1!';

const framework = (file: string) =>
	JSON.stringify(resolve(import.meta.dir, '../../src/bootstrap', file));

interface Change {
	readonly id: string;
	readonly customer: string;
	readonly status?: string;
	readonly created: number;
	readonly subscription?: string;
	readonly price?: string;
	readonly type?: string;
	/** The period end on the subscription itself, where older Stripe API versions put it. */
	readonly end?: number;
}

function delivery({
	id,
	customer,
	status = 'active',
	created,
	subscription = `sub_${customer.slice(4)}`,
	price = 'price_pro',
	type = 'customer.subscription.updated',
	end,
}: Change) {
	const body = JSON.stringify({
		id,
		type,
		created,
		data: {
			object: {
				id: subscription,
				customer,
				status,
				current_period_end: end,
				items: {
					data: [
						{ price: { id: 'price_addon' }, current_period_end: 1 },
						{ price: { id: price }, current_period_end: 4102444800 },
					],
				},
			},
		},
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

const free = { plan: 'free', status: 'none', periodEnd: null, stripeSubscriptionId: null };

const periodEnd = '2100-01-01T00:00:00.000Z';

test.each(['none', 'rls'] as const)(
	'a Stripe subscription belongs to its owner with tenancy %s',
	(tenancy) =>
		withPostgresProvisioningFixture(async (fixture) => {
			const rls = tenancy === 'rls';

			const root = await mkdtemp(join(tmpdir(), 'strata-billing-routes-'));

			const operationsRole = fixture.ownerRole.replace('strata_perm_owner_', 'strata_billing_ops_');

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

			const environment = {
				APP_ENV: 'test',
				APP_URL: 'http://localhost',
				APP_DATABASE_URL: fixture.connectionUrl(fixture.runtimeRole),
				DATABASE_URL: fixture.connectionUrl(fixture.runtimeRole),
				MIGRATION_DATABASE_URL: fixture.connectionUrl(
					decodeURIComponent(new URL(process.env.MIGRATION_DATABASE_URL ?? '').username),
				),
				...(rls
					? {
							OPERATIONS_DATABASE_URL: fixture.connectionUrl(operationsRole),
						}
					: {}),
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

			const logged: string[] = [];

			let failNext = false;

			const LinkJob = defineJob<Link>({
				name: 'billing.link',
				handle: ({ customer, userId }, _context, services) =>
					services.billing.linkCustomer(customer, userId),
			});

			const app = composeApplication(
				defineApplication({
					name: 'test',
					...(rls ? { tenancy: 'rls' as const, tenants: { subdomains: true } } : {}),
					billing: {
						plans: { price_pro: 'pro', price_team: 'team' },
						onEvent: async (event: StripeWebhookEvent) => {
							seen.push(event.id);

							if (failNext) {
								failNext = false;
								throw new Error('entitlement update failed');
							}
						},
					},
					register: { jobs: [LinkJob] },
					logging: {
						sink: {
							write: (line) => {
								logged.push(line);
							},
						},
					},
					routes: { api: billingRoutes(LinkJob) },
					auth: defineAuth({
						model: users(rls),
						guards: ['api'],
						registration: true,
						emailVerification: false,
					} as never),
				}),
				{ root },
			);

			try {
				if (rls) {
					await fixture.admin.unsafe(
						`CREATE ROLE ${quoteSqlIdentifier(operationsRole)} LOGIN PASSWORD ${quoteSqlLiteral(fixture.password)} NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOINHERIT BYPASSRLS`,
					);
					fixture.ownRole(operationsRole);
				}

				await app.migrations.migrate(environment);

				if (rls) {
					await fixture.admin.unsafe(
						"INSERT INTO tenant (id, slug) VALUES (1, 'default'), (2, 'second') ON CONFLICT DO NOTHING",
					);
				}

				const server = await app.boot({
					mode: 'http',
					environment,
					migrate: false,
					server: { port: 0, hostname: '127.0.0.1' },
				});

				try {
					const url = (path: string) => new URL(path, server.server.url);

					const hosts = { 1: 'localhost', 2: 'second.localhost', 5: 'fifth.localhost' };

					type Workspace = keyof typeof hosts;

					const post = (change: Change) => fetch(url(PATH), delivery(change));

					const call = async (path: string, token: string, workspace: Workspace, body?: object) => {
						const response = await fetch(url(path), {
							method: body ? 'POST' : 'GET',
							body: body && JSON.stringify(body),
							headers: {
								accept: 'application/json',
								'content-type': 'application/json',
								...(token ? { authorization: `Bearer ${token}` } : {}),
								host: hosts[workspace],
							},
						});

						const text = await response.text();

						return { status: response.status, body: JSON.parse(text || 'null') };
					};

					/** A signed-in user; in a workspace application, the member of one workspace. */
					const owner = async (name: string, workspace: Workspace) => {
						const email = `${name}@example.test`;

						expect(
							(await call('/api/v1/auth/register', '', workspace, { name, email, password }))
								.status,
						).toBe(201);

						const [account] = await fixture.admin.unsafe(
							'SELECT id FROM users ORDER BY id DESC LIMIT 1',
						);

						if (rls) {
							await fixture.admin.unsafe(
								`INSERT INTO workspace_memberships (tenant_id, user_id, role, status) VALUES (${workspace}, ${account.id}, 'member', 'active')
									ON CONFLICT (tenant_id, user_id) DO UPDATE SET status = 'active'`,
							);
						}

						const login = await call('/api/v1/auth/login', '', workspace, {
							email,
							password,
							abilities: ['billing:read'],
						});

						expect(login.status).toBe(200);

						const token = String(login.body.token);

						return {
							id: Number(account.id),
							link: (customer: string, path = '/api/v1/link') =>
								call(path, token, workspace, { customer }),
							job: (payload: object) => call('/api/v1/link-job', token, workspace, payload),
							customer: async () =>
								(await call('/api/v1/my-customer', token, workspace, {})).body.customer,
							read: async () => (await call('/api/v1/billing/subscription', token, workspace)).body,
							service: async () => (await call('/api/v1/mine', token, workspace, {})).body,
						};
					};

					const alice = await owner('alice', 1);

					const bob = await owner('bob', 2);

					const links = () =>
						fixture.admin.unsafe(
							'SELECT stripe_customer_id FROM stripe_customer ORDER BY stripe_customer_id',
						);

					expect((await call('/api/v1/billing/subscription', '', 1)).status).toBe(401);
					expect(await alice.read()).toEqual(free);
					expect(await alice.customer()).toBeNull();

					// A visitor nobody signed in cannot link, in either kind of application.
					const anonymous = (path: string, workspace: Workspace, body: object) =>
						call(path, '', workspace, body);

					expect(
						(await anonymous('/api/v1/anonymous-link', 1, { customer: 'cus_visitor' })).status,
					).toBe(401);
					expect(await links()).toEqual([]);
					expect((await anonymous('/api/v1/anonymous-read', 1, {})).status).toBe(rls ? 200 : 401);

					// Signed in, but no member of the workspace the request is in.
					if (rls) {
						const email = 'dave@example.test';

						await call('/api/v1/auth/register', '', 2, { name: 'dave', email, password });
						const login = await call('/api/v1/auth/login', '', 2, { email, password });

						const refused = await call('/api/v1/account-link', String(login.body.token), 1, {
							customer: 'cus_dave',
						});

						expect([refused.status, refused.body.error]).toEqual([
							403,
							expect.stringContaining('not a member of this workspace'),
						]);
						expect(await links()).toEqual([]);
					}

					// A request that fails after linking leaves no link under a workspace's transaction.
					if (rls) {
						expect((await alice.link('cus_lost', '/api/v1/link-then-fail')).status).toBe(500);
						expect(await links()).toEqual([]);
					}

					expect((await alice.link('not-a-customer')).status).toBe(400);
					expect((await alice.link('cus_alice')).status).toBe(200);
					expect((await alice.link('cus_alice')).status).toBe(200);
					expect((await alice.link('cus_second')).status).toBe(409);
					expect((await bob.link('cus_alice')).status).toBe(409);
					expect((await bob.job({ customer: 'cus_bob' })).status).toBe(200);

					expect(await links()).toEqual([
						{ stripe_customer_id: 'cus_alice' },
						{ stripe_customer_id: 'cus_bob' },
					]);
					expect(await alice.customer()).toBe('cus_alice');
					expect(await bob.customer()).toBe('cus_bob');

					// One owner has one customer, whoever writes the row.
					const [ownerColumn, aliceKey] = rls ? ['tenant_id', 1] : ['user_id', alice.id];

					expect(
						await capturePostgresFailure(() =>
							fixture.admin.unsafe(
								`INSERT INTO stripe_customer (stripe_customer_id, ${ownerColumn}) VALUES ('cus_extra', ${aliceKey})`,
							),
						),
					).toBe('23505');

					// A job may link although the request that dispatched it had nobody signed in.
					if (rls) {
						await fixture.admin.unsafe("INSERT INTO tenant (id, slug) VALUES (5, 'fifth')");
					}

					const carol = await owner('carol', rls ? 5 : 1);

					expect(
						(
							await anonymous('/api/v1/anonymous-job', 5, {
								customer: 'cus_carol',
								...(rls ? {} : { userId: carol.id }),
							})
						).status,
					).toBe(200);
					expect(await carol.customer()).toBe('cus_carol');

					const unknown = await post({ id: 'evt_unknown', customer: 'cus_nobody', created: 100 });

					expect(unknown.status).toBe(409);

					const unsigned = delivery({ id: 'evt_1', customer: 'cus_alice', created: 100 });

					unsigned.headers['stripe-signature'] = 't=1,v1=00';
					expect((await fetch(url(PATH), unsigned)).status).toBe(401);

					const first = { id: 'evt_1', customer: 'cus_alice', created: 100 };

					failNext = true;
					expect((await post(first)).status).toBe(500);
					expect(await alice.read()).toEqual(free);

					// The same event delivered twice at once is applied once.
					const together = await Promise.all([post(first), post(first)]);

					const answers = await Promise.all(
						together.map((response) => response.json() as Promise<{ duplicate: boolean }>),
					);

					expect(answers.map((answer) => answer.duplicate).sort()).toEqual([false, true]);
					expect(seen).toEqual(['evt_1', 'evt_1']);

					const active = {
						plan: 'pro',
						status: 'active',
						periodEnd,
						stripeSubscriptionId: 'sub_alice',
					};

					expect(await alice.read()).toEqual(active);
					expect(await alice.service()).toEqual(active);
					expect(await bob.read()).toEqual(free);
					expect(await bob.service()).toEqual(free);

					expect(
						(await post({ id: 'evt_bob', customer: 'cus_bob', created: 100, price: 'price_team' }))
							.status,
					).toBe(200);
					expect(await bob.read()).toMatchObject({ plan: 'team', stripeSubscriptionId: 'sub_bob' });
					expect(await alice.read()).toEqual(active);

					// The status decides whether the price's plan applies.
					let time = 200;

					for (const [status, plan] of [
						['incomplete', 'free'],
						['trialing', 'pro'],
						['active', 'pro'],
						['past_due', 'pro'],
						['unpaid', 'free'],
						['paused', 'free'],
						['incomplete_expired', 'free'],
						['active', 'pro'],
					] as const) {
						time += 1;
						await post({ id: `evt_${time}`, customer: 'cus_alice', created: time, status });
						expect(await alice.read()).toMatchObject({ status, plan });
					}

					// An older event never wins.
					await post({ id: 'evt_old', customer: 'cus_alice', created: 150, status: 'unpaid' });
					expect(await alice.read()).toEqual(active);

					// Two events of one subscription at once: the newer one holds.
					await Promise.all([
						post({ id: 'evt_c1', customer: 'cus_alice', created: 301, status: 'past_due' }),
						post({ id: 'evt_c2', customer: 'cus_alice', created: 302, status: 'trialing' }),
					]);
					expect(await alice.read()).toMatchObject({ status: 'trialing', plan: 'pro' });

					// Stripe creates and activates within one second: either order ends active.
					for (const [name, order] of [
						['forward', ['created', 'updated']],
						['reverse', ['updated', 'created']],
					] as const) {
						for (const kind of order) {
							await post({
								id: `evt_${name}${kind}`,
								customer: 'cus_alice',
								subscription: `sub_${name}`,
								created: 310,
								status: kind === 'created' ? 'incomplete' : 'active',
								type: `customer.subscription.${kind}`,
							});
						}

						expect(await alice.read()).toMatchObject({
							plan: 'pro',
							stripeSubscriptionId: `sub_${name}`,
						});
						await fixture.admin.unsafe(
							`DELETE FROM subscription WHERE stripe_subscription_id = 'sub_${name}'`,
						);
					}

					// A later failed payment of an old subscription does not hide the active one.
					const old = { customer: 'cus_alice', subscription: 'sub_old', price: 'price_team' };

					await post({ ...old, id: 'evt_old1', created: 350, status: 'past_due' });
					await post({ id: 'evt_current', customer: 'cus_alice', created: 351 });
					await post({ ...old, id: 'evt_old2', created: 352, status: 'past_due' });
					expect(await alice.read()).toEqual(active);
					await fixture.admin.unsafe(
						"DELETE FROM subscription WHERE stripe_subscription_id = 'sub_old'",
					);

					// In one second, a cancellation or an activation wins; a first state never does.
					const tie = async (before: Partial<Change>, after: Partial<Change>, expected: string) => {
						await fixture.admin.unsafe(
							"DELETE FROM subscription WHERE stripe_customer_id = 'cus_carol'",
						);

						for (const [index, change] of [before, after].entries()) {
							time += 1;
							const answer = await post({
								id: `evt_tie${time}x${index}`,
								customer: 'cus_carol',
								created: 320,
								...change,
							});

							expect(answer.status).toBe(200);
						}

						expect((await carol.read()).status).toBe(expected);
					};

					await tie({ status: 'active' }, { type: 'customer.subscription.deleted' }, 'canceled');
					await tie({ status: 'past_due' }, { status: 'active' }, 'active');
					await tie({ status: 'active' }, { status: 'incomplete' }, 'active');
					await tie(
						{ status: 'active' },
						{ status: 'trialing', type: 'customer.subscription.created' },
						'active',
					);

					// Among several subscriptions: one with a plan, then the best status, then the latest.
					const shown = async (
						subscriptions: readonly (readonly [string, string, number, string?])[],
						expected: string,
					) => {
						await fixture.admin.unsafe(
							"DELETE FROM subscription WHERE stripe_customer_id = 'cus_carol'",
						);

						for (const [name, status, created, price] of subscriptions) {
							time += 1;
							const answer = await post({
								id: `evt_rank${time}`,
								customer: 'cus_carol',
								subscription: `sub_${name}`,
								status,
								created,
								price,
							});

							expect(answer.status).toBe(200);
						}

						expect((await carol.read()).stripeSubscriptionId).toBe(`sub_${expected}`);
					};

					// A plan comes first.
					await shown(
						[
							['paid', 'past_due', 10],
							['unmapped', 'active', 20, 'price_other'],
						],
						'paid',
					);
					// Active and trialing come before past_due.
					for (const status of ['active', 'trialing']) {
						await shown(
							[
								['good', status, 10],
								['late', 'past_due', 20],
							],
							'good',
						);
					}

					// Without a plan: past_due, then unfinished or unpaid, then ended.
					await shown(
						[
							['late', 'past_due', 10, 'price_other'],
							['unpaid', 'unpaid', 20],
						],
						'late',
					);
					for (const status of ['canceled', 'incomplete_expired']) {
						await shown(
							[
								['unpaid', 'unpaid', 10],
								['ended', status, 20],
							],
							'unpaid',
						);
					}

					// Then the latest event, whichever subscription was stored first.
					await shown(
						[
							['one', 'active', 10],
							['two', 'active', 20],
							['one', 'active', 30],
						],
						'one',
					);

					// An event of one customer never changes another's subscription.
					const theft = await post({
						id: 'evt_theft',
						customer: 'cus_bob',
						subscription: 'sub_alice',
						created: 360,
						type: 'customer.subscription.deleted',
					});

					expect(theft.status).toBe(200);
					expect(await alice.read()).toEqual(active);

					// The subscription's own period end comes before an item's.
					await post({ id: 'evt_period', customer: 'cus_alice', created: 370, end: 4133980800 });
					expect(await alice.read()).toEqual({ ...active, periodEnd: '2101-01-01T00:00:00.000Z' });

					// An unknown price keeps the subscription, without a plan, and says so once.
					logged.length = 0;

					// A price that is a name of every object is as unknown as any other.
					await shown([['odd', 'active', 390, 'constructor']], 'odd');
					expect(await carol.read()).toMatchObject({ status: 'active', plan: 'free' });

					const odd = { id: 'evt_price', customer: 'cus_alice', created: 400, price: 'price_new' };

					// Neither a stale event nor one that gives no plan anyway is worth a warning.
					await post({ ...odd, id: 'evt_pricestale', created: 1, price: 'price_stale' });
					await post({
						...odd,
						id: 'evt_priceunpaid',
						customer: 'cus_carol',
						price: 'price_unpaid',
						status: 'unpaid',
					});
					await post(odd);
					await post(odd);
					expect(await alice.read()).toMatchObject({ status: 'active', plan: 'free' });

					await post({
						id: 'evt_end',
						customer: 'cus_alice',
						created: 500,
						type: 'customer.subscription.deleted',
					});
					await post({ id: 'evt_late', customer: 'cus_alice', created: 600 });
					expect(await alice.read()).toMatchObject({ status: 'canceled', plan: 'free' });

					// A new subscription of the same customer replaces the canceled one.
					await post({
						id: 'evt_again',
						customer: 'cus_alice',
						created: 700,
						subscription: 'sub_new',
					});
					// An unfinished checkout does not hide the one that gives the plan.
					await post({
						id: 'evt_checkout',
						customer: 'cus_alice',
						created: 800,
						subscription: 'sub_unfinished',
						status: 'incomplete',
					});
					expect(await alice.read()).toMatchObject({
						plan: 'pro',
						stripeSubscriptionId: 'sub_new',
					});

					if (!rls) {
						// Without workspaces the application's own login moves or removes a link.
						const dave = await owner('dave', 1);

						const app = new SQL(environment.APP_DATABASE_URL);

						try {
							await app.unsafe(
								`UPDATE stripe_customer SET user_id = ${dave.id} WHERE stripe_customer_id = 'cus_carol'`,
							);
							expect((await dave.read()).stripeSubscriptionId).not.toBeNull();
							expect(await carol.read()).toEqual(free);
							await app.unsafe(
								"DELETE FROM stripe_customer WHERE stripe_customer_id = 'cus_carol'",
							);
						} finally {
							await app.close();
						}

						// A removed link forgets its events, so a resent one applies to the next owner.
						expect((await dave.link('cus_carol')).status).toBe(200);

						const resent = await post({
							id: 'evt_priceunpaid',
							customer: 'cus_carol',
							created: 400,
							status: 'unpaid',
						});

						expect(await resent.json()).toMatchObject({ duplicate: false });
						expect(await dave.read()).toMatchObject({ status: 'unpaid' });
					}

					const warnings = () => logged.filter((line) => line.includes('billing.plans'));

					await server.application.stop();
					expect(warnings()).toHaveLength(2);
					expect(warnings()[0]).toContain('constructor');
					expect(warnings()[1]).toContain('price_new');
				} finally {
					await server.application.stop();
				}

				// Commands name the user, or enter a workspace.
				const command = await app.boot({ mode: 'command', environment, migrate: false });

				try {
					const { billing } = command.services;

					if (rls) {
						await expect(billing.subscription()).rejects.toThrow('needs a current workspace');
						await command.commandScope.withWorkspace('1', async () => {
							expect((await billing.subscription()).plan).toBe('pro');
							await expect(billing.linkCustomer('cus_bob')).rejects.toThrow('already has another');
							await expect(billing.subscription(1)).rejects.toThrow('pass no user id');
							expect(await billing.customer()).toBe('cus_alice');
						});
						await command.commandScope.withWorkspace('2', async () => {
							expect((await billing.subscription()).plan).toBe('team');
						});

						// Two workspaces asking for one customer at once: one gets it.
						await fixture.admin.unsafe(
							"INSERT INTO tenant (id, slug) VALUES (3, 'third'), (4, 'fourth')",
						);

						const raced = await Promise.allSettled(
							['3', '4'].map((id) =>
								command.commandScope.withWorkspace(id, () => billing.linkCustomer('cus_raced')),
							),
						);

						expect(raced.map(({ status }) => status).sort()).toEqual(['fulfilled', 'rejected']);
					} else {
						const [alice, bob] = await fixture.admin.unsafe('SELECT id FROM users ORDER BY id');

						expect((await billing.subscription(alice.id)).plan).toBe('pro');
						expect((await billing.subscription(bob.id)).plan).toBe('team');
						await expect(billing.linkCustomer('cus_alice', bob.id)).rejects.toThrow(
							'already has another',
						);
						await expect(billing.subscription()).rejects.toThrow('needs a user');
						expect(await billing.customer(bob.id)).toBe('cus_bob');

						for (const id of [0, 1.5, 2147483648, '1']) {
							await expect(billing.customer(id as number)).rejects.toThrow(
								'A billing user id is a positive integer.',
							);
						}

						await command.commandScope.withDatabase(async () => {
							expect((await billing.subscription(bob.id)).plan).toBe('team');
						});

						// Two users asking for one customer at once: one gets it.
						await fixture.admin.unsafe(
							`DELETE FROM stripe_customer WHERE stripe_customer_id IN ('cus_alice', 'cus_bob')`,
						);

						const raced = await Promise.allSettled([
							billing.linkCustomer('cus_raced', alice.id),
							billing.linkCustomer('cus_raced', bob.id),
						]);

						expect(raced.map(({ status }) => status).sort()).toEqual(['fulfilled', 'rejected']);
					}
				} finally {
					await command.application.stop();
				}

				const count = async (table: string) =>
					(await fixture.admin.unsafe(`SELECT count(*)::int AS n FROM ${table}`))[0].n;

				const runtime = new SQL(environment.APP_DATABASE_URL);

				try {
					if (rls) {
						const inWorkspace = (id: number, statement: string) =>
							runtime.begin(async (tx) => {
								await tx.unsafe(`SELECT set_config('app.tenant_id', '${id}', true)`);

								return tx.unsafe(statement);
							});

						expect(await runtime.unsafe('SELECT * FROM stripe_customer')).toHaveLength(0);
						expect(await inWorkspace(1, 'SELECT * FROM stripe_customer')).toHaveLength(1);
						// Another workspace's customer cannot be moved, removed or claimed.
						for (const statement of [
							'UPDATE stripe_customer SET tenant_id = 1',
							'DELETE FROM stripe_customer',
						]) {
							expect(await capturePostgresFailure(() => inWorkspace(1, statement))).toBe('42501');
						}

						for (const statement of [
							"INSERT INTO stripe_customer VALUES ('cus_forged', 2)",
							`INSERT INTO subscription (stripe_customer_id, stripe_subscription_id, status, stripe_event_time, tenant_id)
								VALUES ('cus_bob', 'sub_forged', 'active', NOW(), 2)`,
						]) {
							expect(await capturePostgresFailure(() => inWorkspace(1, statement))).toBe('42501');
						}

						// Its own row cannot name the other workspace's customer.
						expect(
							await capturePostgresFailure(() =>
								inWorkspace(
									1,
									`INSERT INTO subscription (stripe_customer_id, stripe_subscription_id, status, stripe_event_time, tenant_id)
										VALUES ('cus_bob', 'sub_forged', 'active', NOW(), 1)`,
								),
							),
						).toBe('23503');
						// The webhook's lookup reads one customer and writes none.
						const found = await runtime.begin(async (tx) => {
							await tx.unsafe("SELECT set_config('app.bypass_identifier', 'cus_bob', true)");

							return tx.unsafe('SELECT tenant_id FROM stripe_customer');
						});

						expect([...found]).toEqual([{ tenant_id: 2 }]);
						expect(
							await capturePostgresFailure(() =>
								runtime.begin(async (tx) => {
									await tx.unsafe("SELECT set_config('app.bypass_identifier', 'cus_new', true)");
									await tx.unsafe("INSERT INTO stripe_customer VALUES ('cus_new', 2)");
								}),
							),
						).toBe('42501');

						// A deleted workspace takes its link, subscriptions and event records.
						await fixture.admin.unsafe('DELETE FROM workspace_memberships WHERE tenant_id = 2');
						await fixture.admin.unsafe('DELETE FROM users WHERE tenant_id = 2');
						await fixture.admin.unsafe('DELETE FROM tenant WHERE id = 2');
						expect(await count('stripe_customer WHERE tenant_id = 2')).toBe(0);
						expect(await count('stripe_customer WHERE tenant_id = 1')).toBe(1);
						expect(await count("subscription WHERE stripe_customer_id = 'cus_bob'")).toBe(0);
						expect(await count('stripe_webhook_event WHERE tenant_id = 2')).toBe(0);

						// The documented operations grants move a link; what hangs on it follows.
						await fixture.admin.unsafe(
							`GRANT USAGE ON SCHEMA public TO ${quoteSqlIdentifier(operationsRole)};
							GRANT SELECT (id, slug, status) ON public.tenant TO ${quoteSqlIdentifier(operationsRole)};
							GRANT SELECT, UPDATE ON stripe_customer TO ${quoteSqlIdentifier(operationsRole)};
							INSERT INTO tenant (id, slug) VALUES (6, 'sixth')`,
						);

						const operations = new SQL(environment.OPERATIONS_DATABASE_URL as string);

						try {
							await operations.unsafe(
								"UPDATE stripe_customer SET tenant_id = 6 WHERE stripe_customer_id = 'cus_alice'",
							);
						} finally {
							await operations.close();
						}

						for (const table of ['subscription', 'stripe_webhook_event']) {
							expect(
								await count(`${table} WHERE stripe_customer_id = 'cus_alice' AND tenant_id <> 6`),
							).toBe(0);
							expect(await count(`${table} WHERE tenant_id = 6`)).toBeGreaterThan(0);
						}
					} else {
						// Deleting the user removes its link and subscriptions, whoever deletes it.
						const [linked] = await fixture.admin.unsafe(
							"SELECT user_id FROM stripe_customer WHERE stripe_customer_id = 'cus_raced'",
						);

						await fixture.admin.unsafe(
							`INSERT INTO subscription (stripe_customer_id, stripe_subscription_id, status, stripe_event_time)
								VALUES ('cus_raced', 'sub_raced', 'active', NOW())`,
						);
						await runtime.unsafe(`DELETE FROM users WHERE id = ${linked.user_id}`);
						expect(await count("stripe_customer WHERE stripe_customer_id = 'cus_raced'")).toBe(0);
						expect(await count("subscription WHERE stripe_customer_id = 'cus_raced'")).toBe(0);
					}
				} finally {
					await runtime.close();
				}

				// Rollback refuses while rows remain, then drops the three tables, and migrates again.
				await expect(app.migrations.rollback(environment)).rejects.toThrow('0004_billing_schema');
				await fixture.admin.unsafe('TRUNCATE stripe_webhook_event, stripe_customer CASCADE');

				const tables = async () =>
					count(
						"pg_tables WHERE schemaname = 'public' AND tablename IN ('stripe_customer', 'subscription', 'stripe_webhook_event')",
					);

				await app.migrations.rollback(environment, { step: 1 });
				expect(await tables()).toBe(0);
				await app.migrations.migrate(environment);
				expect(await tables()).toBe(3);
			} finally {
				await rm(root, { force: true, recursive: true });
			}
		}),
	90_000,
);
