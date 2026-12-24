import { afterAll, expect, test } from 'bun:test';

import { Job } from '@getstrata/core/queue';
import { JobRegistry } from '@getstrata/core/queue/jobRegistry';
import {
	createProductionQueue,
	createTrackedJob,
	type QueueServices,
	RedisStreamsQueue,
} from '@getstrata/core/queue/publicQueue';
import { streamQueueKey } from '@getstrata/core/queue/redisQueue';
import { RedisClient } from 'bun';

import { workspaceQueueIdentity } from '../../src/bootstrap/application/services';
import { runWithTenant } from '../../src/core/tenant/tenantContext';

const redisUrl = `${process.env.REDIS_URL ?? 'redis://redis:6379'}/15`;

const prefix = `strata-test:${crypto.randomUUID()}`;

const queueKeys = [`${prefix}:high`, `${prefix}:default`, `${prefix}:low`] as const;

// Constructing a producer must not access the failed-job store.
const failedJobs = {} as QueueServices;

const client = new RedisClient(redisUrl);

afterAll(async () => {
	await client.del(...queueKeys.map(streamQueueKey));
	client.close();
});

class AnonymousJob extends Job<{ id: number }> {
	override async handle(): Promise<void> {}
}

test('createTrackedJob names an otherwise unregistered job instance', () => {
	const registry = new JobRegistry();

	const job = new AnonymousJob();

	expect(registry.resolveName(job)).toBeUndefined();
	expect(createTrackedJob(registry, 'orders.ship', job)).toBe(job);
	expect(registry.resolveName(job)).toBe('orders.ship');
});

test('the production factory rejects an unknown driver name', () => {
	const registry = new JobRegistry();

	expect(() => createProductionQueue('async' as never, { failedJobs, registry })).toThrow(
		'QUEUE_DRIVER must be sync or redis.',
	);
});

test('the redis driver requires a redis url', () => {
	expect(() => createProductionQueue('redis', { failedJobs, registry: new JobRegistry() })).toThrow(
		'QUEUE_DRIVER="redis" requires REDIS_URL to be set.',
	);
});

test('the Redis driver writes tracked jobs to the configured priority stream', async () => {
	const registry = new JobRegistry();

	const queue = createProductionQueue('redis', {
		redisUrl,
		failedJobs,
		registry,
		runtime: { visibilityMs: 60_000, queueKeys },
	});

	try {
		expect(queue).toBeInstanceOf(RedisStreamsQueue);
		await queue.dispatch(createTrackedJob(registry, 'orders.ship', new AnonymousJob()), { id: 7 });

		const key = streamQueueKey(queueKeys[1]);

		const entries = await client.send('XRANGE', [key, '-', '+']);

		expect(entries).toHaveLength(1);
		const [, fields] = entries[0];

		const raw = fields[fields.indexOf('payload') + 1];

		expect(JSON.parse(raw ?? 'null')).toMatchObject({
			name: 'orders.ship',
			payload: { id: 7 },
			attempts: 0,
		});
	} finally {
		await queue.close?.();
	}
});

test('workspace job identity is bound to the payload at both Redis admission paths and retained on replay', async () => {
	const registry = new JobRegistry();

	const keys = [
		prefix + ':workspace:high',
		prefix + ':workspace:default',
		prefix + ':workspace:low',
	] as const;

	const { capture, handoff } = workspaceQueueIdentity({
		APP_KEY_PREFIX: 'orders',
		TOKEN_HASH_PEPPER: 'fixture-queue-handoff-application-secret',
	});

	expect(capture('cache.invalidate-tags', {})).toBeUndefined();
	const queue = createProductionQueue('redis', {
		redisUrl,
		failedJobs,
		registry,
		runtime: { visibilityMs: 60000, queueKeys: keys },
		captureIdentity: capture,
	});

	const job = createTrackedJob(registry, 'orders.ship', new AnonymousJob());

	const key = streamQueueKey(keys[1]);

	try {
		await runWithTenant({ id: 9, slug: 'nine' }, async () => {
			await queue.capabilities.dispatcher.dispatch(job, { id: 5 });
			await queue.capabilities.controller.enqueue(job, { id: 6 });
		});
		await queue.dispatch(job, { id: 7 });
		const entries = await client.send('XRANGE', [key, '-', '+']);

		expect(entries).toHaveLength(3);
		const messages = entries.map(([, fields]: [string, string[]]) =>
			JSON.parse(fields[fields.indexOf('payload') + 1] ?? 'null'),
		);

		expect(handoff.verify(messages[0]).tenant?.id).toBe(9);
		expect(handoff.verify(messages[1]).tenant?.id).toBe(9);
		expect(handoff.verify(messages[2]).tenant).toBeUndefined();
		expect(() => handoff.verify({ ...messages[0], payload: { id: 99 } })).toThrow('handoff');
		await runWithTenant({ id: 3, slug: 'three' }, async () =>
			queue.replay(job, { id: 5 }, messages[0].jobId, { handoff: messages[0].handoff }),
		);
		const [[, last]] = await client.send('XREVRANGE', [key, '+', '-', 'COUNT', '1']);

		expect(JSON.parse(last[last.indexOf('payload') + 1]).handoff).toBe(messages[0].handoff);
	} finally {
		await queue.close();
		await client.del(key);
	}
});
