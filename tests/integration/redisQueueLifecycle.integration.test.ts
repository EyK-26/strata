import { afterEach, describe, expect, test } from 'bun:test';

import { Job } from '@getstrata/core/queue';
import { JobRegistry } from '@getstrata/core/queue/jobRegistry';
import { resolveQueueConfig, resolveQueueRuntimeConfig } from '@getstrata/core/queue/queueConfig';
import type { QueueServices } from '@getstrata/core/queue/queueServices';
import {
	countPendingQueueJobs,
	pollListPriorities,
	queueInvalidKey,
	queueProcessingKey,
	queueProcessingLeaseKey,
	QueueWorker,
	RedisQueue,
	reserveQueueJob,
} from '@getstrata/core/queue/redisQueue';
import { streamQueueKey, streamRetryKey } from '@getstrata/core/queue/redisStreams';
import { RedisClient } from 'bun';

import { type ScriptedRedisServer, startScriptedRedis } from '../helpers/scriptedRedisServer';

const redisUrl = process.env.REDIS_URL?.trim() || 'redis://127.0.0.1:6379';

const passthroughFailures: Pick<QueueServices, 'recordFailure' | 'runAttempt'> = {
	runAttempt: (_envelope, context, work) => work(context),
	recordFailure: async () => {
		throw new Error('Unexpected failure record.');
	},
};

const retryPolicy = resolveQueueConfig({});

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) {
		await cleanup();
	}
});

function redisFixture(): { client: RedisClient; key: string } {
	const client = new RedisClient(redisUrl);

	const key = `strata:test:redis-queue-lifecycle:${crypto.randomUUID()}`;

	cleanups.push(async () => {
		await client.del(
			key,
			queueProcessingKey(key),
			queueProcessingLeaseKey(key),
			queueInvalidKey(key),
		);
		client.close();
	});

	return { client, key };
}

function scripted(reply: string): ScriptedRedisServer {
	const server = startScriptedRedis((command) => (command[0] === 'EVAL' ? reply : '+OK\r\n'));

	cleanups.push(() => server.stop());

	return server;
}

describe('list reservation primitives', () => {
	test('reserving from an empty list returns null', async () => {
		const { client, key } = redisFixture();

		expect(await reserveQueueJob(client, key, 'owner')).toBeNull();
	});

	test('poll replies with trailing data or an unknown queue slot are rejected', async () => {
		const trailing = new RedisClient(scripted('*2\r\n$1\r\n0\r\n$1\r\nx\r\n').url);

		cleanups.push(() => trailing.close());
		await expect(pollListPriorities(trailing, ['high'], 'owner', 'id', false)).rejects.toThrow(
			'Invalid Redis list poll response',
		);

		const blankSlot = new RedisClient(scripted('*3\r\n$1\r\n1\r\n$1\r\n1\r\n$2\r\n{}\r\n').url);

		cleanups.push(() => blankSlot.close());
		await expect(pollListPriorities(blankSlot, ['', 'low'], 'owner', 'id', false)).rejects.toThrow(
			'Invalid Redis list poll response',
		);
	});
});

describe('RedisQueue replay', () => {
	test('requires a replay identity and preserves the supplied one', async () => {
		const { client, key } = redisFixture();

		const registry = new JobRegistry();

		class Replayed extends Job<{ value: number }> {
			override async handle(): Promise<void> {}
		}

		const job = new Replayed();

		registry.register('test.redis.replay', () => job);
		registry.track('test.redis.replay', job);
		const queue = new RedisQueue(redisUrl, registry, [key, key, key]);

		cleanups.push(() => queue.close());

		await expect(queue.replay(job, { value: 1 }, '')).rejects.toThrow(
			'Replay identity is required.',
		);
		expect(await client.llen(key)).toBe(0);

		await queue.replay(job, { value: 2 }, 'original-job-id');
		const stored = JSON.parse(String(await client.rpop(key)));

		expect(stored).toMatchObject({
			name: 'test.redis.replay',
			jobId: 'original-job-id',
			payload: { value: 2 },
			attempts: 0,
		});
	});
});

describe('QueueWorker stop and lease renewal', () => {
	test('a stopped worker does not poll, and a stop during the idle wait ends reservation', async () => {
		const { key } = redisFixture();

		const stopped = new QueueWorker(redisUrl, passthroughFailures, new JobRegistry(), 5, [key]);

		cleanups.push(() => stopped.close());
		stopped.requestStop();
		expect(await stopped.processNext()).toBe(false);

		const waiting = new QueueWorker(redisUrl, passthroughFailures, new JobRegistry(), 5, [key]);

		cleanups.push(() => waiting.close());
		const started = performance.now();

		const pending = waiting.processNext();

		await Bun.sleep(30);
		waiting.requestStop();
		expect(await pending).toBe(false);
		expect(performance.now() - started).toBeLessThan(2000);
	});

	async function runWhileLosingLease(
		loseLease: (client: RedisClient, key: string) => Promise<void>,
	): Promise<{ client: RedisClient; key: string }> {
		const { client, key } = redisFixture();

		const registry = new JobRegistry();

		let lost!: () => void;

		const leaseGone = new Promise<void>((resolve) => {
			lost = resolve;
		});

		let release!: () => void;

		const finished = new Promise<void>((resolve) => {
			release = resolve;
		});

		class Slow extends Job {
			override async handle() {
				lost();
				await finished;
			}
		}

		const name = `test.redis.lease.${crypto.randomUUID()}`;

		registry.register(name, () => new Slow());
		await client.lpush(key, JSON.stringify({ name, payload: {} }));

		const worker = new QueueWorker(
			redisUrl,
			passthroughFailures,
			registry,
			0,
			[key],
			retryPolicy,
			30,
		);

		cleanups.push(() => worker.close());
		const running = worker.processNext();

		await leaseGone;
		await loseLease(client, key);
		// Several heartbeat intervals elapse after ownership is lost.
		await Bun.sleep(80);
		release();
		expect(await running).toBe(true);

		return { client, key };
	}

	test('a renewal rejected by Redis marks ownership lost and skips acknowledgement', async () => {
		const { client, key } = await runWhileLosingLease(async (redis, queueKey) => {
			await redis.del(queueProcessingLeaseKey(queueKey));
		});

		// The reservation stays in the processing list for normal recovery.
		expect(await client.llen(queueProcessingKey(key))).toBe(1);
	});

	test('a failing renewal command marks ownership lost and logs the failure', async () => {
		const originalError = console.error;

		const logged: unknown[][] = [];

		console.error = (...args: unknown[]) => {
			logged.push(args);
		};

		try {
			const { client, key } = await runWhileLosingLease(async (redis, queueKey) => {
				await redis.del(queueProcessingLeaseKey(queueKey));
				await redis.set(queueProcessingLeaseKey(queueKey), 'not-a-hash');
			});

			expect(await client.llen(queueProcessingKey(key))).toBe(1);
		} finally {
			console.error = originalError;
		}

		expect(logged.some((args) => args[0] === '[QueueWorker] Lease renewal failed:')).toBe(true);
	});
});

describe('countPendingQueueJobs', () => {
	test('counts list depth across every configured priority', async () => {
		const prefix = `strata:test:pending:${crypto.randomUUID()}`;

		const config = resolveQueueRuntimeConfig({ APP_KEY_PREFIX: prefix });

		const client = new RedisClient(redisUrl);

		cleanups.push(async () => {
			await client.del(...config.queueKeys);
			client.close();
		});
		await client.lpush(config.queueKeys[0], 'a', 'b');
		await client.lpush(config.queueKeys[2], 'c');

		expect(await countPendingQueueJobs(redisUrl, config)).toBe(3);
	});

	test('counts stream entries and scheduled retries for the streams transport', async () => {
		const prefix = `strata:test:pending:${crypto.randomUUID()}`;

		const config = resolveQueueRuntimeConfig({
			APP_KEY_PREFIX: prefix,
			QUEUE_REDIS_TRANSPORT: 'streams',
		});

		const client = new RedisClient(redisUrl);

		const [high, standard] = config.queueKeys;

		cleanups.push(async () => {
			await client.del(
				...config.queueKeys.flatMap((key) => [streamQueueKey(key), streamRetryKey(key)]),
			);
			client.close();
		});
		await client.send('XADD', [streamQueueKey(high), '*', 'job', '{}']);
		await client.send('ZADD', [streamRetryKey(standard), String(Date.now() + 60_000), 'retry']);

		expect(await countPendingQueueJobs(redisUrl, config)).toBe(2);
	});

	test('uses the process configuration by default', async () => {
		expect(await countPendingQueueJobs(redisUrl)).toBeGreaterThanOrEqual(0);
	});
});
