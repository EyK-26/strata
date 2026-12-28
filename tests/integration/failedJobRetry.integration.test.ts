import { describe, expect, test } from 'bun:test';

import { Job } from '#core/queue/index';
import { JobRegistry } from '#core/queue/jobRegistry';
import type { FailedJobId } from '#core/queue/types';

import { resolveQueueRuntimeConfig } from '../../src/core/queue/queueConfig';

const jobRegistry = new JobRegistry();

import { RedisClient } from 'bun';

import { queueKeyForPriority, streamQueueKey } from '#core/queue/redisQueueKeys';
import { RedisStreamsQueue } from '#core/queue/redisStreams';

import { withQueuePersistence } from '../helpers/queuePersistence';
import { restoreEnvVar } from '../helpers/restoreEnv';

const redisUrl = process.env.REDIS_URL?.trim() ?? '';

describe.skipIf(!redisUrl)('failed-job SQL recovery and Redis admission', () => {
	test('a rejected Redis write preserves SQL recovery; successful priority admission precedes deletion', async () => {
		const previousPrefix = process.env.APP_KEY_PREFIX;

		process.env.APP_KEY_PREFIX = `retry-test-${crypto.randomUUID()}`;
		const client = new RedisClient(redisUrl);

		const { queueKeys } = resolveQueueRuntimeConfig(process.env);

		const queue = new RedisStreamsQueue(redisUrl, jobRegistry, queueKeys);

		await withQueuePersistence(async ({ services: service }) => {
			const key = streamQueueKey(queueKeyForPriority('high', queueKeys));

			let id: FailedJobId | undefined;

			let executions = 0;

			class Replay extends Job<{ marker: string }> {
				override readonly priority = 'high';
				override async handle() {
					executions++;
				}
			}

			const name = `test.retry.${crypto.randomUUID()}`;

			const job = new Replay();

			jobRegistry.register(name, () => job);
			jobRegistry.track(name, job);
			try {
				const record = await service.recordFailure({
					jobName: name,
					jobId: 'persisted-job',
					payload: { marker: 'persisted' },
					exception: 'original failure',
				});

				id = record.id;
				// WRONGTYPE is a real Redis admission failure, without disrupting shared Redis.
				await client.set(key, 'unavailable-stream');
				await expect(
					service.retry(id, (failed) => queue.dispatch(job, failed.payload)),
				).rejects.toThrow();
				expect((await service.listRecent()).some((entry) => entry.id === id)).toBe(true);
				await client.del(key);
				await service.retry(id, async (failed) => {
					await queue.dispatch(job, failed.payload);
					expect(Number(await client.send('XLEN', [key]))).toBe(1);
					expect((await service.listRecent()).some((entry) => entry.id === id)).toBe(true);
				});
				expect((await service.listRecent()).some((entry) => entry.id === id)).toBe(false);
				expect(executions).toBe(0);
				const entries = (await client.send('XRANGE', [key, '-', '+'])) as Array<[string, string[]]>;

				expect(entries).toHaveLength(1);
				const envelope = JSON.parse(entries[0]?.[1][1] ?? 'null');

				expect(envelope).toEqual({
					version: 3,
					name,
					payload: { marker: 'persisted' },
					attempts: 0,
					jobId: expect.any(String),
				});
				expect(envelope.jobId.startsWith(`${key}/`)).toBe(true);
				expect(envelope.jobId.slice(key.length + 1)).toMatch(
					/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
				);
			} finally {
				if (id !== undefined) {
					await service.delete(id).catch(() => {});
				}

				await client.del(key);
				queue.close();
				client.close();
				restoreEnvVar('APP_KEY_PREFIX', previousPrefix);
			}
		});
	});
});
