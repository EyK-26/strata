/** Webhooks an application sends, delivered by its own queue on every queue driver. */
import { expect } from 'bun:test';

import { RedisClient, SQL } from 'bun';

import { APPLICATION_WEBHOOKS } from '../../src/bootstrap/application/services';
import { defineAuth } from '../../src/bootstrap/auth/accounts';
import { resolveHttpResponsePolicy } from '../../src/bootstrap/httpResponsePolicy';
import { createWebhooksSchemaMigration } from '../../src/bootstrap/integrations/schema';
import type { ListenerDeclarations } from '../../src/bootstrap/listeners';
import { type Context, defineRoutes, type ModuleServices, post } from '../../src/bootstrap/routes';
import { createInProcessHandler } from '../../src/bootstrap/web/server';
import { DispatchOutboundWebhookJob } from '../../src/bootstrap/webhooks';
import { QUEUE_TOKEN } from '../../src/core/contracts/serviceTokens';
import { service } from '../../src/core/contracts/services';
import { createServiceToken } from '../../src/core/contracts/token';
import { type AfterCommitModelListener, modelEffects } from '../../src/core/database/definitions';
import { createFrameworkSchemaMigration } from '../../src/core/database/migrations/frameworkSchema';
import { defineModel, field } from '../../src/core/database/modelAuthoring';
import { verifyWebhookSignature } from '../../src/core/security/webhookSignature';
import { createAccountTables, defineTestApplication } from '../helpers/definedApplication';
import { User } from '../helpers/definedUser';
import { encryptionKeyring } from '../helpers/encryptionKeyring';
import {
	postgresAdminReachable,
	redisReachable,
	testWithInfrastructure,
} from '../helpers/infrastructure';

class Note extends defineModel({
	table: 'notes',
	fields: { id: field.number(), body: field.string() },
}) {
	static $fillable = ['body'] as const;
	static $timestamps = false;
}

type NoteRow = { id: number; body: string };

const created = createServiceToken<AfterCommitModelListener<NoteRow>>('test.notes.created');

/** Every committed note is sent to the subscribers of "notes.created". */
const notes = {
	services: [
		service(created, {
			lifetime: 'application',
			dependencies: [QUEUE_TOKEN, APPLICATION_WEBHOOKS] as const,
			create:
				(queue, webhooks): AfterCommitModelListener<NoteRow> =>
				async (data, { database }) => {
					await webhooks.dispatch(database, queue, 'notes.created', data);
				},
		}),
	],
	modelEffects: [modelEffects(Note, [{ action: 'created', afterCommit: created }])],
} satisfies ListenerDeclarations;

/** A module route that sends a webhook with the database of its request. */
class OrderController {
	constructor(private readonly services: ModuleServices) {}

	async store({ request, database }: Context) {
		const order = (await request.json()) as { id: number };

		await this.services
			.resolve(APPLICATION_WEBHOOKS)
			.dispatch(database, this.services.queue, 'orders.paid', order);

		return Response.json(order, { status: 201 });
	}
}

for (const driver of ['sync', 'redis'] as const) {
	testWithInfrastructure(
		postgresAdminReachable && (driver === 'sync' || redisReachable),
		'PostgreSQL or Redis is not reachable',
	)(
		`${driver}: deliveries are selected, signed, retried within their bound and recorded`,
		async () => {
			const prefix = `webhook-delivery-${crypto.randomUUID()}`;

			const fixture = await defineTestApplication(
				{
					webhooks: true,
					auth: defineAuth({ model: User, guards: ['api'], mfa: false }),
					register: {
						models: [Note],
						listeners: [notes],
						modules: [
							{
								name: 'orders',
								routes: defineRoutes({
									store: post('/orders', [OrderController, 'store'], { csrf: 'exempt' }),
								}),
							},
						],
					},
				},
				'webhook_delivery',
			);

			const environment = {
				...fixture.environment,
				QUEUE_DRIVER: driver,
				QUEUE_MAX_ATTEMPTS: '3',
				QUEUE_BACKOFF_MS: '0',
				REDIS_URL: driver === 'redis' ? (process.env.REDIS_URL ?? '') : '',
				APP_KEY_PREFIX: prefix,
				WEBHOOK_ALLOW_PRIVATE: 'true',
				WEBHOOK_SIGNATURE_HEADER: 'x-shop-signature',
				KMS_ENCRYPTION_KEYRING: encryptionKeyring(),
			};

			const secrets = new Map<string, string>();

			const received: Array<{ path: string; event: string; deliveryId: string }> = [];

			// Every delivery must verify with the secret of its subscription.
			const receiver = Bun.serve({
				hostname: '127.0.0.1',
				port: 0,
				async fetch(request) {
					const path = new URL(request.url).pathname;

					const raw = await request.text();

					const { id } = verifyWebhookSignature(
						raw,
						request.headers.get('x-shop-signature'),
						secrets.get(path) ?? 'no subscription secret',
					);

					received.push({
						path,
						event: (JSON.parse(raw) as { event: string }).event,
						deliveryId: id,
					});

					const first = received.filter((row) => row.path === path).length === 1;

					const down =
						path === '/permanent' || path === '/recording' || (path === '/transient' && first);

					return new Response('receiver answer', { status: down ? 503 : 200 });
				},
			});

			let stop = async () => {};

			try {
				const owner = new SQL(fixture.database.url);

				try {
					await createFrameworkSchemaMigration('0001_framework').up(owner);
					await createAccountTables(owner);
					await createWebhooksSchemaMigration('0004_webhooks_schema').up(owner);
					await owner.unsafe('CREATE TABLE notes (id SERIAL PRIMARY KEY, body TEXT NOT NULL)');
					// The delivery row of the event "recording" cannot be written.
					await owner.unsafe(
						"ALTER TABLE webhook_deliveries ADD CONSTRAINT recording_fault CHECK (event <> 'recording')",
					);
				} finally {
					await owner.close();
				}

				const app = await fixture.app.boot({
					mode: driver === 'redis' ? 'worker' : 'command',
					environment,
					migrate: false,
				});

				stop = async () => {
					expect((await app.application.stop()).successful).toBe(true);
				};

				const worker = driver === 'redis' ? app.worker : undefined;

				// Takes exactly the jobs a step queues: an idle poll of the real worker blocks for seconds.
				const drain = async (jobs: number) => {
					for (let job = 0; worker && job < jobs; job++) {
						expect(await worker.processNext()).toBe(true);
					}
				};

				const run = <T>(work: Parameters<typeof app.invoke<T>>[1]) =>
					app.invoke({ kind: 'command', actor: { kind: 'system', policy: 'test.webhooks' } }, work);

				const webhooks = await app.application.run((scope) => scope.resolve(APPLICATION_WEBHOOKS));

				const queue = await app.application.run((scope) => scope.resolve(QUEUE_TOKEN));

				const subscribe = async (url: string, events: string) => {
					const hook = await run(({ database }) => webhooks.subscribe(database, { url, events }));

					secrets.set(new URL(url).pathname, hook.signingSecret);

					return hook;
				};

				const publish = async (event: string, url: string, attempts: number) => {
					const hook = await subscribe(url, event);

					await run(({ database }) => webhooks.dispatch(database, queue, event, { probe: event }));
					await drain(attempts);

					return hook;
				};

				const deliveries = (event: string) =>
					run(async ({ database }) =>
						Array.from(
							await database.execute<{ response_status: number | null; outcome: string }>({
								text: 'SELECT outcome, response_status FROM webhook_deliveries WHERE event = $1 ORDER BY id',
								params: [event],
							}),
						),
					);

				const failed = () => app.queueServices.listRecent();

				await publish('transient', `${receiver.url}transient`, 2);
				expect(await deliveries('transient')).toEqual([
					{ outcome: 'http_error', response_status: 503 },
					{ outcome: 'delivered', response_status: 200 },
				]);
				const retried = received.filter((row) => row.path === '/transient');

				expect(retried).toHaveLength(2);
				expect(new Set(retried.map((row) => row.deliveryId)).size).toBe(1);
				expect(await failed()).toEqual([]);

				await publish('permanent', `${receiver.url}permanent`, 3);
				expect((await deliveries('permanent')).map((row) => row.outcome)).toEqual([
					'http_error',
					'http_error',
					'http_error',
				]);
				expect(await failed()).toHaveLength(1);

				const closed = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response() });

				const unreachable = closed.url.href;

				closed.stop(true);
				await publish('transport', unreachable, 3);
				expect(await failed()).toHaveLength(2);
				await publish('recording', `${receiver.url}recording`, 3);
				const terminal = await failed();

				expect(terminal).toHaveLength(3);
				for (const event of ['permanent', 'recording']) {
					// A recording failure keeps the delivery failure it happened beside.
					expect(terminal.find((row) => row.payload.event === event)?.exception).toContain(
						'HTTP 503',
					);
				}

				for (const row of terminal) {
					expect(Object.keys(row.payload).sort()).toEqual([
						'body',
						'deliveryId',
						'event',
						'webhookId',
					]);
					for (const secret of secrets.values()) {
						expect(JSON.stringify(row.payload)).not.toContain(secret);
					}
				}

				// A subscription removed before its job runs receives nothing and is not retried.
				const removed = await subscribe(`${receiver.url}removed`, 'removed');

				await run(({ database }) => webhooks.remove(database, removed.id));
				await queue.dispatch(new DispatchOutboundWebhookJob(), {
					webhookId: removed.id,
					event: 'removed',
					body: '{}',
					deliveryId: 'a'.repeat(64),
				});
				await drain(1);
				expect(await deliveries('removed')).toEqual([
					{ outcome: 'removed', response_status: null },
				]);
				expect(received.filter((row) => row.path === '/removed')).toEqual([]);
				expect(await failed()).toHaveLength(3);

				// A message without a delivery id delivers nothing and ends as one failed job.
				const malformed = await subscribe(`${receiver.url}malformed`, 'malformed');

				await queue.dispatch(new DispatchOutboundWebhookJob(), {
					webhookId: malformed.id,
					event: 'malformed',
					body: '{}',
				} as never);
				await drain(3);
				expect(received.filter((row) => row.path === '/malformed')).toEqual([]);
				expect(await deliveries('malformed')).toEqual([]);
				expect(
					(await failed())
						.filter((row) => row.payload.event === 'malformed')
						.map((row) => row.exception),
				).toEqual([expect.stringContaining('Invalid webhook.dispatch payload.')]);

				for (const [name, events] of [
					['wildcard', '*'],
					['matching', 'notes.created'],
					['different', 'orders.paid'],
				] as const) {
					await subscribe(`${receiver.url}${name}`, events);
				}

				const inactive = await subscribe(`${receiver.url}inactive`, '*');

				await run(({ database }) => webhooks.remove(database, inactive.id));
				const pathsOf = (event: string) =>
					received
						.filter((row) => row.event === event)
						.map((row) => row.path)
						.sort();

				// A rolled-back write sends nothing: the deliveries below would include its webhooks.
				await expect(
					run(({ database }) =>
						database.transaction(async (transaction) => {
							await transaction.model(Note).create({ body: 'rolled back' });
							throw new Error('rollback');
						}),
					),
				).rejects.toThrow('rollback');

				await run(({ database }) => database.model(Note).create({ body: 'committed' }));
				await drain(2);
				expect(pathsOf('notes.created')).toEqual(['/matching', '/wildcard']);

				const answer = createInProcessHandler({
					routes: app.routes,
					policy: resolveHttpResponsePolicy(environment),
				});

				const ordered = await answer(
					new Request('http://localhost/api/v1/orders', {
						method: 'POST',
						headers: { 'content-type': 'application/json' },
						body: JSON.stringify({ id: 42 }),
					}),
				);

				expect(ordered.status).toBe(201);
				await drain(2);
				expect(pathsOf('orders.paid')).toEqual(['/different', '/wildcard']);
				expect(
					new Set(
						received.filter((row) => row.event === 'orders.paid').map((row) => row.deliveryId),
					).size,
				).toBe(2);
			} finally {
				receiver.stop(true);
				try {
					await stop();
				} finally {
					if (driver === 'redis') {
						const redis = new RedisClient(process.env.REDIS_URL);

						try {
							const keys = (await redis.send('KEYS', [`${prefix}:*`])) as string[];

							if (keys.length) {
								await redis.del(...keys);
							}
						} finally {
							redis.close();
						}
					}

					await fixture.cleanup();
				}
			}
		},
	);
}
