import assert from 'node:assert/strict';
import { resolve } from 'node:path';

import type { Application, CommandScope } from '@getstrata/core/contracts/application';
import type { ExecutionPersistence } from '@getstrata/core/contracts/persistence';
import type { DatabaseSession } from '@getstrata/core/database/session';
import { verifyWebhookSignature } from '@getstrata/core/security/webhookSignature';
import { RedisClient } from 'bun';

const { APPLICATION_WEBHOOKS: STARTER_WEBHOOK_OPTIONS_TOKEN } =
	await import('@getstrata/bootstrap/application');
const { CORE_QUEUE_TOKEN } = await import('@getstrata/core/contracts/serviceTokens');
const { bootstrapApp } = await import(resolve('src/bootstrap/createApp.ts'));
const { Note } = await import(resolve('src/models/Note.ts'));
const { default: Dispatch } = await import(resolve('src/jobs/dispatchOutboundWebhookJob.ts'));
type Delivery = {
	id: string;
	event: string;
	payload: string;
	response_status: number | null;
	outcome: string;
};
const redisUrl = process.env.QUEUE_DRIVER === 'redis' ? process.env.REDIS_URL : undefined;
if (process.env.QUEUE_DRIVER === 'redis')
	assert.ok(redisUrl, 'Redis consumer requires its configured URL');
let owner: Application | undefined;
let redis: RedisClient | undefined;
let receiver: ReturnType<typeof Bun.serve> | undefined;
let baselineEmpty = false;
const failures: unknown[] = [];
const pattern = `${process.env.APP_KEY_PREFIX}:*`;
try {
	const app = await bootstrapApp({
		onConstructed: (application: Application) => {
			owner = application;
		},
		migrate: false,
		mode: redisUrl ? 'worker' : 'command',
	});
	const failed: import('@getstrata/core/queue/createAppQueue').QueueServices = app.queueServices;
	const run = <T>(work: (database: DatabaseSession) => T | Promise<T>): Promise<T> =>
		app.invoke(
			{ kind: 'command', actor: { kind: 'system', policy: 'fixture.webhook' } },
			({ database }: ExecutionPersistence) => work(database),
		);
	redis = redisUrl ? new RedisClient(redisUrl) : undefined;
	if (redis) assert.deepEqual(await redis.send('KEYS', [pattern]), []);
	baselineEmpty = true;
	console.log(JSON.stringify({ ownedRedisPattern: redis ? pattern : null, baselineEmpty: true }));
	const worker = redisUrl ? app.worker : undefined;
	if (redisUrl) assert.ok(worker, 'Redis fixture requires the app-owned worker transport');
	const queue = await app.application.run((scope: CommandScope) => scope.resolve(CORE_QUEUE_TOKEN));
	const webhooks = await app.application.run((scope: CommandScope) =>
		scope.resolve(STARTER_WEBHOOK_OPTIONS_TOKEN),
	);
	const secrets = new Map<string, string>();
	const received: Array<{ path: string; event: string; deliveryId: string }> = [];
	const ownedReceiver = Bun.serve({
		hostname: '127.0.0.1',
		port: 0,
		async fetch(request) {
			const path = new URL(request.url).pathname;
			const raw = await request.text();
			// Every delivery must verify with the subscription secret; the id names the delivery.
			const { id } = verifyWebhookSignature(
				raw,
				request.headers.get(webhooks.signatureHeader),
				secrets.get(path) ?? 'missing subscription secret',
			);
			const { event } = JSON.parse(raw) as { event: string };
			received.push({ path, event, deliveryId: id });
			const count = received.filter((row) => row.path === path).length;
			return new Response('owned response body', {
				status:
					path === '/permanent' || path === '/recording' || (path === '/transient' && count === 1)
						? 503
						: 200,
			});
		},
	});
	receiver = ownedReceiver;
	async function drain() {
		if (worker)
			for (let i = 0; i < 30 && (await worker.processNext()); i++) {
				/* Bounded processing through the real worker. */
			}
	}
	async function subscribe(url: string, events: string, active = true) {
		const hook = await run((database) => webhooks.subscribe(database, { url, events }));
		secrets.set(new URL(url).pathname, hook.signingSecret);
		if (!active) await run((database) => webhooks.remove(database, hook.id));
		return hook;
	}
	async function dispatch(event: string, url: string) {
		const hook = await subscribe(url, event);
		await run((database) => webhooks.dispatch(database, queue, event, { probe: event }));
		await drain();
		return hook;
	}
	const deliveriesFor = (event: string) =>
		run((database) =>
			database.execute<Delivery>({
				text: 'SELECT id, event, payload, response_status, outcome FROM webhook_deliveries WHERE event = $1 ORDER BY id',
				params: [event],
			}),
		);
	await dispatch('transient', `${ownedReceiver.url}transient`);
	assert.deepEqual(
		(await deliveriesFor('transient')).map((row) => [row.outcome, row.response_status]),
		[
			['http_error', 503],
			['delivered', 200],
		],
	);
	const transientIds = received
		.filter((row) => row.path === '/transient')
		.map((row) => row.deliveryId);
	assert.equal(transientIds.length, 2);
	assert.equal(new Set(transientIds).size, 1, 'Every retry of one delivery carries its id');
	assert.equal((await failed.listRecent()).length, 0);
	await dispatch('permanent', `${ownedReceiver.url}permanent`);
	assert.deepEqual(
		(await deliveriesFor('permanent')).map((row) => row.outcome),
		['http_error', 'http_error', 'http_error'],
	);
	assert.equal((await failed.listRecent()).length, 1);
	const closed = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('unused') });
	const unavailable = closed.url.href;
	closed.stop(true);
	await dispatch('transport', unavailable);
	assert.equal((await failed.listRecent()).length, 2);
	// The fixture's trigger rejects this event's delivery row after the delivery is attempted.
	await dispatch('recording', `${ownedReceiver.url}recording`);
	assert.equal((await failed.listRecent()).length, 3);
	const terminalRows = await failed.listRecent();
	assert.ok(
		terminalRows.every((row) => row.failed_at instanceof Date && typeof row.payload === 'object'),
	);
	assert.ok(
		terminalRows.find((row) => row.payload.event === 'permanent')?.exception.includes('HTTP 503'),
	);
	assert.ok(
		terminalRows.find((row) => row.payload.event === 'recording')?.exception.includes('HTTP 503'),
		'Recording faults must retain the original delivery failure',
	);
	for (const row of terminalRows) {
		assert.deepEqual(Object.keys(row.payload).sort(), ['body', 'deliveryId', 'event', 'webhookId']);
		assert.ok(
			[...secrets.values()].every((secret) => !JSON.stringify(row.payload).includes(secret)),
			'failed_job must not hold the secret',
		);
	}
	// A subscription removed before its job runs receives nothing and is not retried.
	const removed = await subscribe(`${ownedReceiver.url}removed`, 'removed');
	await run((database) => webhooks.remove(database, removed.id));
	await queue.dispatch(new Dispatch(), {
		webhookId: removed.id,
		event: 'removed',
		body: '{}',
		deliveryId: 'a'.repeat(64),
	});
	await drain();
	assert.deepEqual(
		(await deliveriesFor('removed')).map((row) => [row.response_status, row.outcome]),
		[[null, 'removed']],
	);
	assert.equal(received.filter((row) => row.path === '/removed').length, 0);
	assert.equal((await failed.listRecent()).length, 3);
	// A message without a delivery id (the 7.0 form, which also carried url and secret) is
	// refused: nothing is delivered, no delivery row is written and the job is a failed job.
	const unversionedHook = await subscribe(`${ownedReceiver.url}unversioned`, 'unversioned');
	await queue.dispatch(new Dispatch(), {
		webhookId: unversionedHook.id,
		event: 'unversioned',
		url: `${ownedReceiver.url}unversioned-payload-url`,
		secret: 'unversioned-payload-secret',
		body: JSON.stringify({ event: 'unversioned' }),
	} as never);
	await drain();
	assert.equal(received.filter((row) => row.event === 'unversioned').length, 0);
	assert.deepEqual(Array.from(await deliveriesFor('unversioned')), []);
	const refused = (await failed.listRecent()).filter((row) => row.payload.event === 'unversioned');
	assert.equal(refused.length, 1);
	assert.ok(refused[0]?.exception.includes('Invalid webhook.dispatch payload.'));
	for (const [name, events, active] of [
		['wildcard', '*', true],
		['matching', 'notes.created', true],
		['different', 'orders.paid', true],
		['inactive', '*', false],
	] as const)
		await subscribe(`${ownedReceiver.url}${name}`, events, active);
	await run((database) => database.model(Note).create({ body: 'committed note' }));
	await drain();
	assert.deepEqual(
		received
			.filter((row) => row.event === 'notes.created')
			.map((row) => row.path)
			.sort(),
		['/matching', '/wildcard'],
	);
	// The generated README's route example: queue and options resolved at route composition.
	const orderRoute = Object.entries(app.routes).find(([path]) =>
		path.endsWith('/qualification/orders'),
	);
	assert.ok(orderRoute, `Route example missing from ${Object.keys(app.routes).join(', ')}`);
	const orderHandler: unknown = orderRoute[1];
	assert.ok(
		typeof orderHandler === 'object' &&
			orderHandler !== null &&
			'POST' in orderHandler &&
			typeof orderHandler.POST === 'function',
		'Route example must expose a POST handler',
	);
	const ordered = await orderHandler.POST(
		new Request(`http://localhost${orderRoute[0]}`, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ id: 42 }),
		}),
	);
	assert.equal(ordered.status, 201, await ordered.clone().text());
	await drain();
	const paid = received.filter((row) => row.event === 'orders.paid');
	assert.deepEqual(paid.map((row) => row.path).sort(), ['/different', '/wildcard']);
	assert.equal(new Set(paid.map((row) => row.deliveryId)).size, 2, 'One id per delivery');
	const before = received.length;
	await assert.rejects(
		run((database) =>
			database.transaction(async (transaction) => {
				await transaction.model(Note).create({ body: 'rolled back note' });
				throw new Error('owned rollback');
			}),
		),
	);
	await drain();
	assert.equal(received.length, before);
	console.log(
		JSON.stringify({
			consumer: 'webhook-delivery-selection-and-recovery',
			signedDeliveries: received.length,
			routeComposition: 'dispatched',
			queue: process.env.QUEUE_DRIVER,
			transientAttempts: 2,
			terminalAttempts: 3,
			recoveredFailures: 3,
			rollback: 'no delivery',
		}),
	);
} catch (error) {
	failures.push(error);
} finally {
	try {
		await receiver?.stop(true);
	} catch (error) {
		failures.push(error);
	}
	let applicationClosed = !owner;
	if (owner) {
		try {
			assert.ok((await owner.stop()).successful);
			applicationClosed = true;
		} catch (error) {
			failures.push(error);
		}
	}
	if (redis) {
		try {
			if (applicationClosed && baselineEmpty) {
				const keys = (await redis.send('KEYS', [pattern])) as string[];
				assert.ok(keys.every((key) => key.startsWith(`${process.env.APP_KEY_PREFIX}:`)));
				if (keys.length) await redis.del(...keys);
				assert.deepEqual(await redis.send('KEYS', [pattern]), []);
				console.log(JSON.stringify({ ownedRedisCleanup: keys, restoredEmptyBaseline: true }));
			} else if (!applicationClosed)
				failures.push(new Error('Application stop unconfirmed; Redis prefix retained'));
		} catch (error) {
			failures.push(error);
		}
		try {
			redis.close();
		} catch (error) {
			failures.push(error);
		}
	}
}
if (failures.length === 1) throw failures[0];
if (failures.length > 1) throw new AggregateError(failures, 'Webhook consumer and cleanup failed');
