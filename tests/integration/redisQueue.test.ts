import { describe, expect, test } from 'bun:test';

import { Job } from '@getstrata/core/queue';
import { JobRegistry } from '@getstrata/core/queue/jobRegistry';

import { resolveQueueRuntimeConfig } from '../../src/core/queue/queueConfig';

const jobRegistry = new JobRegistry();

import {
	QUEUE_DEFAULT_KEY,
	QUEUE_HIGH_KEY,
	QUEUE_LOW_KEY,
	queueKeyForPriority,
	RedisStreamsQueue,
	streamQueueKey,
} from '@getstrata/core/queue/redisQueue';
import { RedisClient } from 'bun';

describe('redis queue', () => {
	const redisUrl = `${process.env.REDIS_URL ?? 'redis://redis:6379'}/15`;

	const prefix = `queue-dispatch-${crypto.randomUUID()}`;

	const keys: [string, string, string] = [`${prefix}:high`, `${prefix}:default`, `${prefix}:low`];

	test('queueKeyForPriority maps priorities to redis queue keys', () => {
		expect(queueKeyForPriority('high')).toBe(QUEUE_HIGH_KEY);
		expect(queueKeyForPriority('low')).toBe(QUEUE_LOW_KEY);
		expect(queueKeyForPriority('default')).toBe(QUEUE_DEFAULT_KEY);
		expect(queueKeyForPriority()).toBe(QUEUE_DEFAULT_KEY);
	});

	test('RedisStreamsQueue dispatches registered jobs to the configured priority stream', async () => {
		const client = new RedisClient(redisUrl);

		const queue = new RedisStreamsQueue(redisUrl, jobRegistry, keys);

		class EchoJob extends Job<{ message: string }> {
			override readonly priority = 'low' as const;

			override async handle(): Promise<void> {}
		}

		const echoJob = new EchoJob();

		jobRegistry.register('test.redis.dispatch', () => echoJob);
		jobRegistry.track('test.redis.dispatch', echoJob);

		try {
			await client.del(streamQueueKey(keys[2]));
			await queue.dispatch(echoJob, { message: 'queued' });

			const entries = await client.send('XRANGE', [streamQueueKey(keys[2]), '-', '+']);

			expect(JSON.stringify(entries)).toContain('test.redis.dispatch');
			expect(JSON.stringify(entries)).toContain('queued');
		} finally {
			await client.del(streamQueueKey(keys[2]));
			queue.close();
			client.close();
		}
	});

	test('RedisStreamsQueue rejects unregistered jobs', async () => {
		const queue = new RedisStreamsQueue(redisUrl, jobRegistry, keys);

		class UntrackedJob extends Job<{ message: string }> {
			override async handle(): Promise<void> {}
		}

		try {
			await expect(queue.dispatch(new UntrackedJob(), { message: 'nope' })).rejects.toThrow(
				'Job is not registered with the queue worker registry.',
			);
		} finally {
			queue.close();
		}
	});
});

test('Redis producers retain their application namespace after process environment changes', async () => {
	const original = process.env.APP_KEY_PREFIX;

	const prefix = `queue-owner-${crypto.randomUUID()}`;

	const driftPrefix = `queue-drift-${crypto.randomUUID()}`;

	const url = process.env.REDIS_URL;

	if (!url) {
		throw new Error('Owned Redis fixture is required');
	}

	const client = new RedisClient(url);

	const registry = new JobRegistry();

	class Owned extends Job {
		static override readonly jobName = 'owned-namespace';
		async handle() {}
	}

	registry.register(Owned.jobName, () => new Owned());
	process.env.APP_KEY_PREFIX = prefix;
	const config = resolveQueueRuntimeConfig(process.env);

	const streams = new RedisStreamsQueue(url, registry, config.queueKeys);

	const key = queueKeyForPriority('default', config.queueKeys);

	expect(key).toBe(`${prefix}:queue:default`);
	expect(queueKeyForPriority()).toBe(QUEUE_DEFAULT_KEY);

	process.env.APP_KEY_PREFIX = driftPrefix;
	const driftKey = queueKeyForPriority('default', resolveQueueRuntimeConfig(process.env).queueKeys);

	expect(driftKey).not.toBe(key);

	try {
		await streams.dispatch(new Owned(), {});
		expect(await client.send('XLEN', [streamQueueKey(key)])).toBe(1);
		expect(await client.send('XLEN', [streamQueueKey(driftKey)])).toBe(0);
	} finally {
		await client.del(key, driftKey, streamQueueKey(key), streamQueueKey(driftKey));
		streams.close();
		client.close();

		if (original === undefined) {
			delete process.env.APP_KEY_PREFIX;
		} else {
			process.env.APP_KEY_PREFIX = original;
		}
	}
});
