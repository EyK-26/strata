import { afterAll, expect, test } from 'bun:test';

import { Job } from '@getstrata/core/queue';
import { JobRegistry } from '@getstrata/core/queue/jobRegistry';
import {
	createProductionQueue,
	createTrackedJob,
	type QueueServices,
	RedisQueue,
} from '@getstrata/core/queue/publicQueue';
import { RedisClient } from 'bun';

const redisUrl = `${process.env.REDIS_URL ?? 'redis://redis:6379'}/15`;

const prefix = `strata-test:${crypto.randomUUID()}`;

const queueKeys = [`${prefix}:high`, `${prefix}:default`, `${prefix}:low`] as const;

// The redis transports never touch failed-job services at construction time.
const failedJobs = {} as QueueServices;

const client = new RedisClient(redisUrl);

afterAll(async () => {
	await client.del(...queueKeys);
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

test('the redis driver requires a redis url', () => {
	expect(() => createProductionQueue('redis', { failedJobs, registry: new JobRegistry() })).toThrow(
		'QUEUE_DRIVER="redis" requires REDIS_URL to be set.',
	);
});

test('the redis lists transport pushes tracked jobs onto the configured priority list', async () => {
	const registry = new JobRegistry();

	const queue = createProductionQueue('redis', {
		redisUrl,
		failedJobs,
		registry,
		runtime: { transport: 'lists', visibilityMs: 60_000, queueKeys },
	});

	try {
		expect(queue).toBeInstanceOf(RedisQueue);
		await queue.dispatch(createTrackedJob(registry, 'orders.ship', new AnonymousJob()), { id: 7 });

		const raw = await client.lpop(queueKeys[1]);

		expect(JSON.parse(raw ?? 'null')).toMatchObject({
			name: 'orders.ship',
			payload: { id: 7 },
			attempts: 0,
		});
	} finally {
		await queue.close?.();
	}
});
