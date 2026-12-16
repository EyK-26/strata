import { afterEach, describe, expect, test } from 'bun:test';

import { Job } from '@getstrata/core/queue';
import { JobRegistry } from '@getstrata/core/queue/jobRegistry';
import { resolveQueueRuntimeConfig } from '@getstrata/core/queue/queueConfig';
import { readRedisQueueDepth } from '@getstrata/core/queue/queueMetrics';
import type { QueueServices } from '@getstrata/core/queue/queueServices';
import {
	ensureStreamGroup,
	RedisStreamsQueue,
	RedisStreamsWorker,
	reserveStreamJob,
	STREAM_GROUP,
	streamQueueKey,
	streamRetryKey,
	updateStreamReservation,
} from '@getstrata/core/queue/redisQueue';
import { RedisClient } from 'bun';

import { pollStreamPriorities } from '../../src/core/queue/redisStreams';
import { startScriptedRedis } from '../helpers/scriptedRedisServer';

const redisUrl = process.env.REDIS_URL?.trim() || 'redis://127.0.0.1:6379';

const passthroughFailures: Pick<QueueServices, 'admit' | 'recordFailure' | 'runAttempt'> = {
	admit: () => ({ accepted: true }),
	runAttempt: (_envelope, context, work) => work(context),
	recordFailure: async () => {
		throw new Error('Unexpected failure record.');
	},
};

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
		await client.del(streamQueueKey(key), streamRetryKey(key));
		client.close();
	});

	return { client, key };
}

describe('Streams reservations', () => {
	test('reserving from an empty stream returns null', async () => {
		const { client, key } = redisFixture();

		await ensureStreamGroup(client, key);
		expect((await reserveStreamJob(client, key, 'owner')).reservation).toBeNull();
	});

	test('poll replies with trailing data or an unknown queue slot are rejected', async () => {
		for (const reply of [
			'*3\r\n$1\r\n0\r\n$3\r\n0-0\r\n$1\r\nx\r\n',
			'*6\r\n$1\r\n1\r\n$1\r\n2\r\n$3\r\n1-0\r\n$2\r\n{}\r\n:1\r\n$3\r\n0-0\r\n',
		]) {
			const server = startScriptedRedis((command) => (command[0] === 'EVAL' ? reply : '+OK\r\n'));

			cleanups.push(() => server.stop());
			const client = new RedisClient(server.url);

			cleanups.push(() => client.close());
			await expect(pollStreamPriorities(client, ['high'], 'owner', ['0-0'])).rejects.toThrow(
				'Invalid Redis stream poll response',
			);
		}
	});

	test('two equal payloads have independent identities, ownership and acknowledgements', async () => {
		const { client, key } = redisFixture();

		const payload = JSON.stringify({ name: 'job', payload: { id: 1 } });

		await ensureStreamGroup(client, key);
		await client.send('XADD', [streamQueueKey(key), '*', 'payload', payload]);
		await client.send('XADD', [streamQueueKey(key), '*', 'payload', payload]);
		const first = (await reserveStreamJob(client, key, 'first')).reservation;

		const second = (await reserveStreamJob(client, key, 'second')).reservation;

		if (!first || !second) {
			throw new Error('Missing reservations');
		}

		expect(first.id).not.toBe(second.id);
		expect(first.payload).toBe(payload);
		expect(second.payload).toBe(payload);
		const pending = () =>
			client.send('XPENDING', [streamQueueKey(key), STREAM_GROUP, '-', '+', '10']) as Promise<
				Array<[string, string, number, number]>
			>;

		expect((await pending()).map(([id, owner]) => [id, owner])).toEqual([
			[first.id, 'first'],
			[second.id, 'second'],
		]);
		expect(await updateStreamReservation(client, key, first, 'ack')).toBe(true);
		expect(Number(await client.send('XLEN', [streamQueueKey(key)]))).toBe(1);
		expect((await pending()).map(([id, owner]) => [id, owner])).toEqual([[second.id, 'second']]);
		expect((await reserveStreamJob(client, key, 'third')).reservation).toBeNull();
		expect(await updateStreamReservation(client, key, second, 'ack')).toBe(true);
		expect(await pending()).toEqual([]);
	});
});

describe('RedisStreamsQueue replay', () => {
	test('requires a replay identity from its namespace and preserves the supplied one', async () => {
		const { client, key } = redisFixture();

		const registry = new JobRegistry();

		class Replayed extends Job<{ value: number }> {
			override async handle(): Promise<void> {}
		}

		const job = new Replayed();

		registry.register('test.redis.replay', () => job);
		registry.track('test.redis.replay', job);
		const queue = new RedisStreamsQueue(redisUrl, registry, [key, key, key]);

		cleanups.push(() => queue.close());

		for (const invalid of ['', 'original-job-id']) {
			await expect(queue.replay(job, { value: 1 }, invalid)).rejects.toThrow(
				'Replay identity does not belong to this Streams namespace',
			);
		}

		expect(Number(await client.send('XLEN', [streamQueueKey(key)]))).toBe(0);

		const identity = `${streamQueueKey(key)}/${crypto.randomUUID()}`;

		await queue.replay(job, { value: 2 }, identity);
		const entries = (await client.send('XRANGE', [streamQueueKey(key), '-', '+'])) as Array<
			[string, string[]]
		>;

		expect(entries).toHaveLength(1);
		expect(JSON.parse(entries[0]?.[1][1] ?? 'null')).toMatchObject({
			name: 'test.redis.replay',
			jobId: identity,
			payload: { value: 2 },
			attempts: 0,
		});
	});
});

describe('RedisStreamsWorker stop', () => {
	test('a stopped worker does not poll, and a stop during the idle wait ends reservation', async () => {
		const { client, key } = redisFixture();

		const stopped = new RedisStreamsWorker(redisUrl, passthroughFailures, new JobRegistry(), 5, [
			key,
		]);

		cleanups.push(() => stopped.close());
		stopped.requestStop();
		expect(await stopped.processNext()).toBe(false);
		expect(await client.send('EXISTS', [streamQueueKey(key)])).toBe(0);

		const waiting = new RedisStreamsWorker(redisUrl, passthroughFailures, new JobRegistry(), 5, [
			key,
		]);

		cleanups.push(() => waiting.close());
		const started = performance.now();

		const pending = waiting.processNext();

		await Bun.sleep(30);
		waiting.requestStop();
		expect(await pending).toBe(false);
		expect(performance.now() - started).toBeLessThan(2000);
	});
});

describe('readRedisQueueDepth', () => {
	test('counts stream depth across every priority and scheduled retries', async () => {
		const prefix = `strata:test:pending:${crypto.randomUUID()}`;

		const config = resolveQueueRuntimeConfig({ APP_KEY_PREFIX: prefix });

		const client = new RedisClient(redisUrl);

		const [high, standard, low] = config.queueKeys;

		cleanups.push(async () => {
			await client.del(
				...config.queueKeys.flatMap((key) => [streamQueueKey(key), streamRetryKey(key)]),
			);
			client.close();
		});
		await client.send('XADD', [streamQueueKey(high), '*', 'payload', '{}']);
		await client.send('XADD', [streamQueueKey(high), '*', 'payload', '{}']);
		await client.send('XADD', [streamQueueKey(low), '*', 'payload', '{}']);
		expect((await readRedisQueueDepth(redisUrl, config.queueKeys)).total).toBe(3);
		await client.send('ZADD', [streamRetryKey(standard), String(Date.now() + 60_000), 'retry']);
		expect((await readRedisQueueDepth(redisUrl, config.queueKeys)).total).toBe(4);
	});

	test('uses the process configuration by default', async () => {
		expect((await readRedisQueueDepth(redisUrl)).total).toBeGreaterThanOrEqual(0);
	});
});
