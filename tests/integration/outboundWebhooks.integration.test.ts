import { expect, spyOn, test } from 'bun:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ServiceContainer } from '@getstrata/core/contracts/container';
import type { SelectedSession } from '@getstrata/core/contracts/persistence';
import { classifyPostgresFailure } from '@getstrata/core/database/errors';
import type { Migration } from '@getstrata/core/database/migrations/types';
import type { JobContext, QueueDispatcher } from '@getstrata/core/queue';
import * as outboundTransport from '@getstrata/core/security/safeFetch';
import { verifyWebhookSignature } from '@getstrata/core/security/webhookSignature';
import { runWithTenant } from '@getstrata/core/tenant/tenantContext';
import { SQL } from 'bun';

import { compileStarterFeatures } from '../../packages/strata-starter/src/featurePlan';
import { renderStarterSchemaMigration } from '../../packages/strata-starter/src/renderMigrations';
import { renderWebhooksMigration } from '../../packages/strata-starter/src/renderWebhooks';
import {
	APPLICATION_WEBHOOKS,
	DispatchOutboundWebhookJob,
	OutboundWebhooks,
} from '../../src/bootstrap/webhooks';
import { encryptionKeyring } from '../helpers/encryptionKeyring';
import { isolatedConnection, withIsolatedPostgres } from '../helpers/isolatedPostgres';
import {
	createNativePersistenceApplication,
	sessionSql,
} from '../helpers/nativePersistenceApplication';
import { fixtureLayers, parseFixtureArgs } from '../helpers/starterFixture';

const configuration = {
	APP_ENV: 'test',
	APP_USER_AGENT: 'Synthetic Store',
	FEATURE_WEBHOOKS: 'true',
	WEBHOOK_ALLOW_PRIVATE: 'true',
	WEBHOOK_SIGNATURE_HEADER: 'X-Store-Signature',
	KMS_ENCRYPTION_KEYRING: encryptionKeyring(),
};

function useWebhooks(
	tenancy: 'none' | 'rls',
	work: (app: Awaited<ReturnType<typeof createNativePersistenceApplication>>) => Promise<void>,
) {
	return withIsolatedPostgres(async (isolated) => {
		const plan = compileStarterFeatures(
			fixtureLayers(
				parseFixtureArgs([
					'webhook-fixture',
					'--yes',
					'--frontend=react',
					'--auth=cookie',
					'--email-verification',
					'--mfa',
					`--tenancy=${tenancy}`,
					'--webhooks',
				]),
			),
		);

		const dir = await mkdtemp(join(tmpdir(), 'strata-webhook-migrations-'));

		const admin = new SQL(isolated.url);

		try {
			for (const [index, source] of [
				renderStarterSchemaMigration(plan),
				renderWebhooksMigration(plan),
			].entries()) {
				if (!source) {
					throw new Error('Expected the generated migration for this webhook test.');
				}

				const file = join(dir, `migration-${index}.ts`);

				await writeFile(
					file,
					source.replace(
						'@getstrata/core/database/schema',
						import.meta.resolve('@getstrata/core/database/schema'),
					),
				);
				const { default: migration }: { default: Migration } = await import(file);

				await migration.up(admin);
			}
		} finally {
			await admin.close();
			await rm(dir, { force: true, recursive: true });
		}

		const app = await createNativePersistenceApplication({
			default: 'main',
			connections: { main: isolatedConnection(isolated) },
		});

		try {
			await work(app);
		} finally {
			await app.close();
		}
	}, 'outbound_webhook');
}

function capturedJobs() {
	const messages: { payload: object; run: (context: JobContext) => Promise<void> }[] = [];

	const queue: QueueDispatcher = {
		async dispatch(job, payload, options) {
			expect(job).toBeInstanceOf(DispatchOutboundWebhookJob);
			expect(options).toEqual({ immediate: true });
			messages.push({ payload, run: (context) => job.handle(payload, context) });
		},
	};

	function take() {
		const message = messages.shift();

		if (!message) {
			throw new Error('Expected an admitted webhook job.');
		}

		return message;
	}

	return { queue, messages, take };
}

function jobContext(webhooks: OutboundWebhooks, execution: Partial<JobContext> = {}): JobContext {
	const services = new ServiceContainer();

	services.set(APPLICATION_WEBHOOKS, webhooks);

	return { jobId: 'webhook-attempt', signal: new AbortController().signal, services, ...execution };
}

test(
	'webhook subscription and dispatch reject invalid inputs before persisting or publishing',
	() =>
		useWebhooks('none', async (app) => {
			const webhooks = new OutboundWebhooks(configuration);

			const disabled = new OutboundWebhooks({ ...configuration, FEATURE_WEBHOOKS: 'false' });

			const { queue, messages } = capturedJobs();

			await app.run(async (db) => {
				const sql = sessionSql(db);

				for (const input of [null, {}, { url: 'https://receiver.example.test' }]) {
					await expect(webhooks.subscribe(db, input)).rejects.toThrow(
						'A webhook URL and event name are required.',
					);
				}

				for (const input of [
					{ url: false, events: '*' },
					{ url: `https://receiver.example.test/${'x'.repeat(2048)}`, events: '*' },
					{ url: 'https://receiver.example.test', events: ['*'] },
					{ url: 'https://receiver.example.test', events: 'bad event' },
				]) {
					await expect(webhooks.subscribe(db, input)).rejects.toThrow(
						'Invalid webhook URL or event.',
					);
				}

				await expect(
					webhooks.subscribe(db, { url: 'https://receiver.example.test/#fragment', events: '*' }),
				).rejects.toThrow('Webhook URLs must not include a fragment.');
				await expect(
					disabled.subscribe(db, { url: 'https://receiver.example.test/', events: '*' }),
				).rejects.toThrow('Outbound webhooks require KMS_ENCRYPTION_KEYRING.');
				await expect(webhooks.dispatch(db, queue, '*', null)).rejects.toThrow(
					'Invalid webhook event name.',
				);
				await expect(
					webhooks.dispatch(db, queue, 'order.created', 'é'.repeat(16384)),
				).rejects.toThrow('Webhook body exceeds 32 KiB.');
				await expect(
					webhooks.dispatch(db, queue, 'order.created', {}, { webhookId: 99 }),
				).rejects.toThrow('Matching webhook subscription was not found.');
				await disabled.dispatch(db, queue, '*', 'é'.repeat(16384));
				await disabled.deliver(
					{ webhookId: 1, event: 'order.created', body: '{}', deliveryId: 'a'.repeat(64) },
					jobContext(disabled),
				);
				await sql.unsafe(`CREATE FUNCTION decline_subscription() RETURNS trigger LANGUAGE plpgsql
				AS $$ BEGIN RETURN NULL; END $$`);
				await sql.unsafe(`CREATE TRIGGER decline_subscription BEFORE INSERT ON webhooks
				FOR EACH ROW EXECUTE FUNCTION decline_subscription()`);
				await expect(
					webhooks.subscribe(db, { url: 'https://receiver.example.test/', events: '*' }),
				).rejects.toThrow('Webhook subscription could not be created.');
				expect(await webhooks.list(db, 0)).toEqual([]);
				expect(await webhooks.diagnostics(db, 1)).toEqual([]);
				expect(messages).toEqual([]);
			});
		}),
	10_000,
);

test(
	'webhook attempts preserve the signed body and retry identity while recording each outcome',
	() =>
		useWebhooks('none', async (app) => {
			const webhooks = new OutboundWebhooks(configuration);

			const { queue, messages, take } = capturedJobs();

			const attempts: {
				path: string;
				body: string;
				id: string;
				method: string;
				agent: string | null;
				contentType: string | null;
			}[] = [];

			const secrets = new Map<string, string>();

			const receiver = Bun.serve({
				hostname: '127.0.0.1',
				port: 0,
				async fetch(request) {
					const path = new URL(request.url).pathname;

					const secret = secrets.get(path);

					if (!secret) {
						return new Response('Unexpected destination', { status: 404 });
					}

					const body = await request.text();

					const { id } = verifyWebhookSignature(
						body,
						request.headers.get('x-store-signature'),
						secret,
					);

					attempts.push({
						path,
						body,
						id,
						method: request.method,
						agent: request.headers.get('user-agent'),
						contentType: request.headers.get('content-type'),
					});

					if (path === '/redirect') {
						return new Response(null, { status: 302, headers: { location: '/target' } });
					}

					const failed = path === '/retry' && attempts.length === 1;

					return new Response('receiver response', { status: failed ? 503 : 200 });
				},
			});

			const disconnectedReceiver = Bun.listen({
				hostname: '127.0.0.1',
				port: 0,
				socket: {
					data(socket) {
						socket.end();
					},
				},
			});

			try {
				await app.run(async (db) => {
					const sql = sessionSql(db);

					async function subscribe(path: string, events = 'order.created') {
						const hook = await webhooks.subscribe(db, {
							url: new URL(path, receiver.url).href,
							events,
						});

						secrets.set(path, hook.signingSecret);

						return hook;
					}

					const { signingSecret, ...retry } = await subscribe('/retry');

					const { signingSecret: wildcardSecret, ...wildcard } = await subscribe('/target', '*');

					const removed = await subscribe('/removed');

					const unrelated = await subscribe('/unrelated', 'order.cancelled');

					expect(signingSecret).toMatch(/^[a-zA-Z0-9_-]{43}$/u);
					expect(wildcardSecret).not.toBe(signingSecret);
					expect(retry.created_at).toBeInstanceOf(Date);
					expect(await webhooks.list(db, retry.id)).toEqual([
						wildcard,
						{
							id: removed.id,
							url: removed.url,
							events: removed.events,
							created_at: removed.created_at,
						},
						{
							id: unrelated.id,
							url: unrelated.url,
							events: unrelated.events,
							created_at: unrelated.created_at,
						},
					]);
					const [stored] = await sql.unsafe<{ secret: string }>(
						'SELECT secret FROM webhooks WHERE id=$1',
						[retry.id],
					);

					expect(stored?.secret).toMatch(/^enc:v2:/u);
					expect(stored?.secret).not.toContain(signingSecret);
					const body = '{"event":"order.created","data":{"id":7,"customer":"Å"}}';

					const publish = (webhookId?: number) =>
						webhooks.dispatch(
							db,
							queue,
							'order.created',
							{ id: 7, customer: 'Å' },
							{ id: 'public-event', ...(webhookId === undefined ? {} : { webhookId }) },
						);

					await webhooks.remove(db, removed.id);
					await expect(webhooks.remove(db, removed.id)).rejects.toThrow(
						'Webhook subscription was not found.',
					);
					expect(await sql.unsafe('SELECT secret FROM webhooks WHERE id=$1', [removed.id])).toEqual(
						[{ secret: null }],
					);
					await publish();
					expect(messages.map(({ payload }) => payload)).toEqual([
						{
							webhookId: retry.id,
							deliveryId: expect.stringMatching(/^[a-f0-9]{64}$/u),
							event: 'order.created',
							body,
						},
						{
							webhookId: wildcard.id,
							deliveryId: expect.stringMatching(/^[a-f0-9]{64}$/u),
							event: 'order.created',
							body,
						},
					]);
					const first = take();

					const second = take();

					const context = jobContext(webhooks, { database: db });

					await publish(retry.id);
					expect(take().payload).toEqual(first.payload);
					await expect(first.run(context)).rejects.toThrow('Webhook delivery failed: HTTP 503.');
					await first.run(context);
					await first.run(context);
					await second.run(context);
					const [initial, repeated, target] = attempts;

					assert.ok(initial && repeated && target);
					expect(attempts).toEqual([
						{
							path: '/retry',
							body,
							id: expect.stringMatching(/^[a-f0-9]{64}$/u),
							method: 'POST',
							agent: 'Synthetic Store (webhooks)',
							contentType: 'application/json',
						},
						initial,
						{ ...initial, path: '/target', id: expect.stringMatching(/^[a-f0-9]{64}$/u) },
					]);
					expect(first.payload).toHaveProperty('deliveryId', initial.id);
					expect(initial.id).toBe(repeated.id);
					expect(target.id).not.toBe(initial.id);
					expect(second.payload).toHaveProperty('deliveryId', target.id);
					expect(await webhooks.diagnostics(db, retry.id)).toEqual([
						{
							attempted_at: expect.any(Date),
							delivery_id: initial.id,
							event: 'order.created',
							response_status: 200,
							outcome: 'delivered',
						},
						{
							attempted_at: expect.any(Date),
							delivery_id: initial.id,
							event: 'order.created',
							response_status: 503,
							outcome: 'http_error',
						},
					]);
					expect(
						await sql.unsafe(
							'SELECT payload FROM webhook_deliveries WHERE webhook_id=$1 ORDER BY id',
							[retry.id],
						),
					).toEqual([{ payload: body }, { payload: body }]);

					const corrupt = await subscribe('/unreadable');

					const redirect = await subscribe('/redirect');

					const disconnected = await webhooks.subscribe(db, {
						url: `http://127.0.0.1:${disconnectedReceiver.port}/`,
						events: '*',
					});

					await sql.unsafe("UPDATE webhooks SET secret = 'unreadable' WHERE id=$1", [corrupt.id]);
					for (const [hook, status, outcome, reason] of [
						[corrupt, null, 'secret_unavailable', 'secret_unavailable'],
						[redirect, 302, 'http_error', 'HTTP 302'],
						[disconnected, null, 'transport_error', 'transport_error'],
					] as const) {
						await publish(hook.id);
						await expect(take().run(context)).rejects.toThrow(
							`Webhook delivery failed: ${reason}.`,
						);
						expect(await webhooks.diagnostics(db, hook.id)).toEqual([
							{
								attempted_at: expect.any(Date),
								delivery_id: expect.stringMatching(/^[a-f0-9]{64}$/u),
								event: 'order.created',
								response_status: status,
								outcome,
							},
						]);
					}

					expect(attempts.map(({ path }) => path)).toEqual([
						'/retry',
						'/retry',
						'/target',
						'/redirect',
					]);

					const canceled = new AbortController();

					const reason = new Error('fixture canceled attempt');

					canceled.abort(reason);
					await webhooks.dispatch(db, queue, 'order.created', {}, { webhookId: disconnected.id });
					await expect(take().run({ ...context, signal: canceled.signal })).rejects.toBe(reason);
					expect(await webhooks.diagnostics(db, disconnected.id)).toHaveLength(1);
				});
			} finally {
				disconnectedReceiver.stop(true);
				receiver.stop(true);
			}
		}),
	15_000,
);

test(
	'tenant webhook attempts use the selected workspace for delivery and diagnostics',
	() =>
		useWebhooks('rls', async ({ run, tenant }) => {
			const webhooks = new OutboundWebhooks({ ...configuration, TENANCY_DRIVER: 'rls' });

			const { queue, messages, take } = capturedJobs();

			const alpha = { id: 1, slug: 'alpha' };

			const beta = { id: 2, slug: 'beta' };

			await run((db) =>
				sessionSql(db).unsafe("INSERT INTO tenant(id,slug) VALUES(1,'alpha'),(2,'beta')"),
			);
			const inWorkspace = <T>(workspace: typeof alpha, work: (db: SelectedSession) => Promise<T>) =>
				tenant(workspace.id, (db) => runWithTenant(workspace, () => work(db)));

			const hook = await inWorkspace(alpha, (db) =>
				webhooks.subscribe(db, { url: 'https://alpha.example.test/', events: '*' }),
			);

			const other = await inWorkspace(beta, (db) =>
				webhooks.subscribe(db, { url: 'https://beta.example.test/', events: '*' }),
			);

			await inWorkspace(beta, async (db) => {
				expect(await webhooks.list(db, 0)).toEqual([
					{ id: other.id, url: other.url, events: '*', created_at: other.created_at },
				]);
				await expect(webhooks.remove(db, hook.id)).rejects.toThrow(
					'Webhook subscription was not found.',
				);
				await webhooks.dispatch(db, queue, 'beta.changed', {}, { id: 'beta-changed' });
			});
			expect(take().payload).toHaveProperty('webhookId', other.id);
			await inWorkspace(alpha, async (db) => {
				await webhooks.dispatch(db, queue, 'alpha.changed', {}, { id: 'domain-event' });
				await webhooks.remove(db, hook.id);
				expect(await webhooks.list(db, 0)).toEqual([]);
			});
			expect(messages.map(({ payload }) => payload)).toEqual([
				{
					webhookId: hook.id,
					event: 'alpha.changed',
					body: '{"event":"alpha.changed","data":{}}',
					deliveryId: expect.stringMatching(/^[a-f0-9]{64}$/u),
				},
			]);
			const wrongWorkspace = jobContext(webhooks, {
				tenant: beta,
				withTenantDatabase: (work) => tenant(2, work),
			});

			const correctWorkspace = jobContext(webhooks, {
				tenant: alpha,
				withTenantDatabase: (work) => tenant(1, work),
			});

			const queued = take();

			await queued.run(wrongWorkspace);
			await queued.run(correctWorkspace);
			await queued.run(correctWorkspace);
			await inWorkspace(beta, async (db) =>
				expect(await webhooks.diagnostics(db, hook.id)).toEqual([]),
			);
			await inWorkspace(alpha, async (db) => {
				const diagnostics = await webhooks.diagnostics(db, hook.id);

				expect(diagnostics).toEqual([
					{
						delivery_id: expect.stringMatching(/^[a-f0-9]{64}$/u),
						event: 'alpha.changed',
						outcome: 'removed',
						response_status: null,
						attempted_at: expect.any(Date),
					},
				]);
				expect(queued.payload).toHaveProperty('deliveryId', diagnostics[0]?.delivery_id);
			});
		}),
	10_000,
);

test(
	'webhook recording errors preserve delivery failures and response cleanup alone does not retry',
	() =>
		useWebhooks('none', async (app) => {
			const webhooks = new OutboundWebhooks(configuration);

			const { queue, take } = capturedJobs();

			const streamCancel = new Error('receiver closed during response cleanup');

			let cleanups = 0;

			const fetch = spyOn(outboundTransport, 'safeFetch');

			try {
				await app.run(async (db) => {
					const sql = sessionSql(db);

					const hook = await webhooks.subscribe(db, {
						url: 'https://receiver.example.test/',
						events: '*',
					});

					const publish = (event: string) =>
						webhooks.dispatch(db, queue, event, {}, { webhookId: hook.id });

					const context = jobContext(webhooks, { database: db });

					await sql.unsafe(
						"ALTER TABLE webhook_deliveries ADD CONSTRAINT fixture_recording_fault CHECK (event = 'normal')",
					);
					fetch.mockResolvedValueOnce(new Response(null, { status: 503 }));
					await publish('rejected');
					const failure = await take()
						.run(context)
						.catch((error: unknown) => error);

					assert.ok(failure instanceof AggregateError);
					assert.ok(failure.cause instanceof Error);
					expect(failure.message).toBe('Webhook delivery failed: HTTP 503. Recording failed.');
					expect(failure.cause.message).toBe('Webhook delivery failed: HTTP 503.');
					expect(failure.errors).toHaveLength(2);
					expect(failure.errors[0]).toBe(failure.cause);
					expect(classifyPostgresFailure(failure.errors[1])?.sqlState).toBe('23514');
					fetch.mockResolvedValueOnce(new Response(null, { status: 204 }));
					await publish('rejected');
					const storeFailure = await take()
						.run(context)
						.catch((error: unknown) => error);

					expect(storeFailure).not.toBeInstanceOf(AggregateError);
					expect(classifyPostgresFailure(storeFailure)?.sqlState).toBe('23514');
					expect(await webhooks.diagnostics(db, hook.id)).toEqual([]);

					fetch.mockResolvedValueOnce(
						new Response(
							new ReadableStream({
								cancel() {
									cleanups++;
									throw streamCancel;
								},
							}),
							{ status: 200 },
						),
					);
					await publish('normal');
					const deliver = take();

					await deliver.run(context);
					await deliver.run(context);
					expect(cleanups).toBe(1);
					expect(fetch).toHaveBeenCalledTimes(3);
					expect(await webhooks.diagnostics(db, hook.id)).toEqual([
						{
							attempted_at: expect.any(Date),
							delivery_id: expect.stringMatching(/^[a-f0-9]{64}$/u),
							event: 'normal',
							response_status: 200,
							outcome: 'delivered',
						},
					]);
				});
			} finally {
				fetch.mockRestore();
			}
		}),
	10_000,
);
