import { describe, expect, test } from 'bun:test';

import { registerDefaultJobs } from '#bootstrap/queue/defaultJobs';
import { Job } from '#core/queue/index';
import { JobRegistry } from '#core/queue/jobRegistry';

const jobRegistry = new JobRegistry();

import { RedisClient } from 'bun';

import { parseQueueJobEnvelope } from '#core/queue/jobEnvelope';
import { runQueueAttempt } from '#core/queue/jobRunner';
import { DEFAULT_QUEUE_RETRY_POLICY } from '#core/queue/queueConfig';
import { queueKeyForPriority, streamQueueKey } from '#core/queue/redisQueueKeys';
import { RedisStreamsQueue } from '#core/queue/redisStreams';

import { defined } from '../helpers/defined';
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
				await client.del(streamQueueKey(queueKeyForPriority()));
				await queue.dispatch(echoJob, { message: 'redis-integration' });

				const entries = (await client.send('XRANGE', [
					streamQueueKey(queueKeyForPriority()),
					'-',
					'+',
				])) as Array<[string, string[]]>;

				expect(entries).toHaveLength(1);

				const rawPayload = entries[0]?.[1][1];

				expect(rawPayload).toBeString();

				const envelope = defined(parseQueueJobEnvelope(rawPayload ?? ''));

				expect(
					await runQueueAttempt(envelope, failedJobs, jobRegistry, {
						retryPolicy: DEFAULT_QUEUE_RETRY_POLICY,
					}),
				).toEqual({ kind: 'completed' });
				expect(messages).toEqual(['redis-integration']);
			});
		} finally {
			await client.del(streamQueueKey(queueKeyForPriority()));
			queue.close();
			client.close();
		}
	});
});
