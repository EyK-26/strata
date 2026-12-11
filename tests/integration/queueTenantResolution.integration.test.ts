import { describe, expect, test } from 'bun:test';

import { RedisClient } from 'bun';

import { Job } from '../../src/core/queue/index';
import { JobRegistry } from '../../src/core/queue/jobRegistry';
import { createIdentityQueue, createQueueHandoff } from '../../src/core/queue/queueHandoff';
import {
	createSystemQueueServices,
	type QueueTenantResolver,
} from '../../src/core/queue/queueServices';
import { queueProcessingKey, QueueWorker, RedisQueue } from '../../src/core/queue/redisQueue';
import {
	RedisStreamsQueue,
	RedisStreamsWorker,
	STREAM_GROUP,
	streamQueueKey,
} from '../../src/core/queue/redisStreams';
import { withQueuePersistence } from '../helpers/queuePersistence';

const redisUrl = process.env.REDIS_URL?.trim() ?? '';

const identity = { actor: { kind: 'system' as const, policy: 'fixture.tenant-job' } };

type Transport = 'lists' | 'streams';

async function scenario(
	transport: Transport,
	resolveTenant: QueueTenantResolver,
	maxAttempts: number,
) {
	const keys = ['high', 'default', 'low'].map(
		(priority) => `strata:queue-tenant:${crypto.randomUUID()}:${priority}`,
	) as [string, string, string];

	const redis = new RedisClient(redisUrl);

	return withQueuePersistence(async ({ invoke }) => {
		const handoff = createQueueHandoff({ key: new Uint8Array(32).fill(41), audience: transport });

		const services = createSystemQueueServices(invoke, { handoff, resolveTenant });

		const registry = new JobRegistry();

		let factories = 0;

		let handled = 0;

		class Report extends Job<{ n: number }> {
			override async handle() {
				handled++;
			}
		}

		registry.register('report', () => {
			factories++;

			return new Report();
		});
		const job = registry.track('report', new Report());

		const queue =
			transport === 'lists'
				? new RedisQueue(redisUrl, registry, keys)
				: new RedisStreamsQueue(redisUrl, registry, keys);

		const policy = { maxAttempts, backoffMs: 0 };

		const worker =
			transport === 'lists'
				? new QueueWorker(redisUrl, services, registry, 0, keys, policy, 300)
				: new RedisStreamsWorker(redisUrl, services, registry, 0, keys, policy, 300);

		try {
			await createIdentityQueue(queue, registry, handoff, {
				...identity,
				tenant: { id: 2 },
			}).dispatch(job, { n: 1 });

			// Streams schedule retries as new entries; give every attempt a chance to run.
			for (let pass = 0; pass < maxAttempts + 1; pass++) {
				await worker.processNext();
			}

			const pending =
				transport === 'lists'
					? await redis.llen(queueProcessingKey(keys[1]))
					: Number((await redis.send('XPENDING', [streamQueueKey(keys[1]), STREAM_GROUP]))[0]);

			return {
				factories,
				handled,
				pending,
				failures: (await services.listRecent()).map((record) => record.exception),
			};
		} finally {
			worker.close();
			queue.close();
			await redis.send('DEL', [
				...keys,
				...keys.map(queueProcessingKey),
				...keys.map(streamQueueKey),
			]);
			redis.close();
		}
	});
}

describe.skipIf(!redisUrl)('queue jobs whose tenant cannot be resolved', () => {
	for (const transport of ['lists', 'streams'] as const) {
		test(`${transport}: a missing tenant is recorded once and acknowledged, never constructed`, async () => {
			const result = await scenario(transport, async () => null, 3);

			expect(result.factories).toBe(0);
			expect(result.handled).toBe(0);
			expect(result.failures).toHaveLength(1);
			expect(result.failures[0]).toContain('Queue job tenant could not be resolved.');
			expect(result.pending).toBe(0);
		});

		test(`${transport}: a failing tenant lookup is retried within the queue policy, then recorded`, async () => {
			let lookups = 0;

			const result = await scenario(
				transport,
				async () => {
					lookups++;

					throw new Error('tenant lookup unavailable');
				},
				2,
			);

			expect(lookups).toBe(2);
			expect(result.handled).toBe(0);
			expect(result.failures).toHaveLength(1);
			expect(result.failures[0]).toContain('tenant lookup unavailable');
			expect(result.pending).toBe(0);
		});

		const unusableAnswers = {
			'a throwing tenant accessor': (id: number) => ({
				id,
				get slug(): string {
					throw new Error('tenant slug accessor failed');
				},
			}),
			'uncloneable tenant metadata': (id: number) => ({
				id,
				slug: 'two',
				metadata: { format: () => 'not data' },
			}),
		};

		for (const [label, answer] of Object.entries(unusableAnswers)) {
			test(`${transport}: ${label} fails permanently, recorded once and acknowledged`, async () => {
				let lookups = 0;

				const result = await scenario(
					transport,
					async (id) => {
						lookups++;

						return answer(id);
					},
					3,
				);

				expect(lookups).toBe(1);
				expect(result.factories).toBe(0);
				expect(result.handled).toBe(0);
				expect(result.failures).toHaveLength(1);
				expect(result.failures[0]).toContain('Queue job tenant is unusable:');
				expect(result.pending).toBe(0);
			});
		}

		test(`${transport}: a lookup that recovers on retry runs the job once`, async () => {
			let lookups = 0;

			const result = await scenario(
				transport,
				async (id) => {
					lookups++;

					if (lookups === 1) {
						throw new Error('transient tenant lookup failure');
					}

					return { id, slug: 'two' };
				},
				2,
			);

			expect(result.handled).toBe(1);
			expect(result.failures).toEqual([]);
			expect(result.pending).toBe(0);
		});
	}
});
