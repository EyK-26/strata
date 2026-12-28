import { afterAll, expect, test } from 'bun:test';

import { RedisClient } from 'bun';

import { Job } from '#core/queue/index';
import { JobRegistry } from '#core/queue/jobRegistry';
import { createProductionQueue } from '#core/queue/queueFactory';
import type { QueueServices } from '#core/queue/queueServices';
import { streamQueueKey } from '#core/queue/redisQueueKeys';
import { RedisStreamsQueue } from '#core/queue/redisStreams';

import { workspaceQueueIdentity } from '../../src/bootstrap/application/services';
import { runWithWorkspace } from '../../src/core/workspace/workspaceContext';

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

test('tracking a job names an otherwise unregistered job instance', () => {
	const registry = new JobRegistry();

	const job = new AnonymousJob();

	expect(registry.resolveName(job)).toBeUndefined();
	expect(registry.track('orders.ship', job)).toBe(job);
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
		await queue.dispatch(registry.track('orders.ship', new AnonymousJob()), { id: 7 });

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

test('workspace job identity is bound to the payload at Redis admission and retained on replay', async () => {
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

	const job = registry.track('orders.ship', new AnonymousJob());

	const key = streamQueueKey(keys[1]);

	try {
		await runWithWorkspace({ id: 9, slug: 'nine' }, async () => {
			await queue.capabilities.dispatcher.dispatch(job, { id: 5 });
			await queue.dispatch(job, { id: 6 });
		});
		await queue.dispatch(job, { id: 7 });
		const entries = await client.send('XRANGE', [key, '-', '+']);

		expect(entries).toHaveLength(3);
		const messages = entries.map(([, fields]: [string, string[]]) =>
			JSON.parse(fields[fields.indexOf('payload') + 1] ?? 'null'),
		);

		expect(handoff.verify(messages[0]).workspace?.id).toBe(9);
		expect(handoff.verify(messages[1]).workspace?.id).toBe(9);
		expect(handoff.verify(messages[2]).workspace).toBeUndefined();
		expect(() => handoff.verify({ ...messages[0], payload: { id: 99 } })).toThrow('handoff');
		await runWithWorkspace({ id: 3, slug: 'three' }, async () =>
			queue.replay(job, { id: 5 }, messages[0].jobId, { handoff: messages[0].handoff }),
		);
		const [[, last]] = await client.send('XREVRANGE', [key, '+', '-', 'COUNT', '1']);

		expect(JSON.parse(last[last.indexOf('payload') + 1]).handoff).toBe(messages[0].handoff);
	} finally {
		await queue.close();
		await client.del(key);
	}
});
