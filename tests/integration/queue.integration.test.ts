import { describe, expect, test } from 'bun:test';

import { registerDefaultJobs } from '@getstrata/bootstrap/queue/defaultJobs';
import { Job } from '@getstrata/core/queue';
import { JobRegistry } from '@getstrata/core/queue/jobRegistry';

const jobRegistry = new JobRegistry();

import { type QueueJobEnvelope, runQueueJob } from '@getstrata/core/queue/jobRunner';
import {
	QUEUE_DEFAULT_KEY,
	RedisStreamsQueue,
	streamQueueKey,
} from '@getstrata/core/queue/redisQueue';
import { RedisClient } from 'bun';

import { withQueuePersistence } from '../helpers/queuePersistence';

interface EchoPayload {
	message: string;
}

describe('Redis queue integration', () => {
	test('dispatches and runs a tracked redis job envelope', async () => {
		const redisUrl = `${process.env.REDIS_URL ?? 'redis://redis:6379'}/15`;

		registerDefaultJobs(jobRegistry);

		const messages: string[] = [];

		class EchoJob extends Job<EchoPayload> {
			override async handle(payload: EchoPayload): Promise<void> {
				messages.push(payload.message);
			}
		}

		const echoJob = new EchoJob();

		jobRegistry.register('test.echo.integration', () => echoJob);
		jobRegistry.track('test.echo.integration', echoJob);
		const queue = new RedisStreamsQueue(redisUrl, jobRegistry);

		const client = new RedisClient(redisUrl);

		try {
			await withQueuePersistence(async ({ services: failedJobs }) => {
				await client.del(streamQueueKey(QUEUE_DEFAULT_KEY));
				await queue.dispatch(echoJob, { message: 'redis-integration' });

				const entries = (await client.send('XRANGE', [
					streamQueueKey(QUEUE_DEFAULT_KEY),
					'-',
					'+',
				])) as Array<[string, string[]]>;

				expect(entries).toHaveLength(1);

				const rawPayload = entries[0]?.[1][1];

				expect(rawPayload).toBeString();

				const envelope = JSON.parse(rawPayload ?? '') as QueueJobEnvelope;

				await runQueueJob(envelope, failedJobs, jobRegistry);

				expect(messages).toEqual(['redis-integration']);
			});
		} finally {
			await client.del(streamQueueKey(QUEUE_DEFAULT_KEY));
			queue.close();
			client.close();
		}
	});
});
