import { describe, expect, test } from 'bun:test';

import { LifecycleCoordinator } from '#core/lifecycle/gracefulShutdown';
import { Job } from '#core/queue/index';
import { serializeQueueJobEnvelope } from '#core/queue/jobEnvelope';
import { JobRegistry } from '#core/queue/jobRegistry';

const jobRegistry = new JobRegistry();

import { RedisClient } from 'bun';

import type { QueueServices } from '#core/queue/queueServices';
import { streamQueueKey } from '#core/queue/redisQueueKeys';
import { STREAM_GROUP, streamRetryKey } from '#core/queue/redisStreamsProtocol';
import { RedisStreamsWorker } from '#core/queue/redisStreamsWorker';

import { createQueuePersistenceFixture } from '../helpers/queuePersistence';

const redisUrl = process.env.REDIS_URL?.trim() ?? '';

const describeRedis = redisUrl ? describe : describe.skip;

async function fixture(
	run: (
		client: RedisClient,
		key: string,
		services: QueueServices,
		persistence: Awaited<ReturnType<typeof createQueuePersistenceFixture>>,
	) => Promise<void>,
) {
	const client = new RedisClient(redisUrl);

	const key = `strata:test:reservation:${crypto.randomUUID()}`;

	const persistence = await createQueuePersistenceFixture();

	try {
		await run(client, key, persistence.services, persistence);
	} finally {
		await client.del(streamQueueKey(key), streamRetryKey(key));
		client.close();
		expect((await persistence.close()).successful).toBe(true);
	}
}

describeRedis('Streams reservation shutdown boundary', () => {
	test('shutdown drains and acknowledges the active Redis job before cleanup without reserving its successor', async () => {
		await fixture(async (client, key, services) => {
			let entered!: () => void;

			let release!: () => void;

			const started = new Promise<void>((resolve) => {
				entered = resolve;
			});

			const gate = new Promise<void>((resolve) => {
				release = resolve;
			});

			let completed = 0;

			class Pending extends Job {
				async handle() {
					entered();
					await gate;
					completed++;
				}
			}

			const name = `test.shutdown.${crypto.randomUUID()}`;

			jobRegistry.register(name, () => new Pending());
			for (let index = 0; index < 2; index++) {
				await client.send('XADD', [
					streamQueueKey(key),
					'*',
					'payload',
					serializeQueueJobEnvelope({ jobId: crypto.randomUUID(), attempts: 0, name, payload: {} }),
				]);
			}

			const worker = new RedisStreamsWorker(redisUrl, services, jobRegistry, 0, [key]);

			const pending = async () =>
				Number((await client.send('XPENDING', [streamQueueKey(key), STREAM_GROUP]))[0]);

			const running = worker.run();

			const lifecycle = new LifecycleCoordinator({ timeoutMs: 2000 });

			const order: string[] = [];

			lifecycle.register('worker', () => worker.requestStop(), 'stop');
			lifecycle.register(
				'worker-drain',
				async () => {
					await running;
					order.push('ack');
				},
				'drain',
			);
			lifecycle.register(
				'telemetry',
				() => {
					order.push('flush');
				},
				'flush',
			);
			lifecycle.register(
				'worker-close',
				() => {
					worker.close();
					order.push('close');
				},
				'close',
			);
			try {
				await started;
				const shutdown = lifecycle.shutdown();

				await Bun.sleep(20);
				expect(order).toEqual([]);
				expect(await pending()).toBe(1);
				release();
				expect((await shutdown).successful).toBe(true);
				expect(completed).toBe(1);
				expect(order).toEqual(['ack', 'flush', 'close']);
				expect(await pending()).toBe(0);
				expect(Number(await client.send('XLEN', [streamQueueKey(key)]))).toBe(1);
			} finally {
				release();
				worker.requestStop();
				await running;
				worker.close();
			}
		});
	});
});
