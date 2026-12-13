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

test('the production factory rejects retired driver names', () => {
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
