/** What still works once the memory of Redis is full: the workers that empty it, and rate limits. */
import { afterAll, beforeAll, expect } from 'bun:test';

import { RedisClient } from 'bun';

import { createRedisThrottleStore } from '#core/http/redisThrottleStore';
import { Job } from '#core/queue/index';
import { serializeQueueJobEnvelope } from '#core/queue/jobEnvelope';
import { createJobLock } from '#core/queue/jobLock';
import { JobRegistry } from '#core/queue/jobRegistry';
import { streamQueueKey } from '#core/queue/redisQueueKeys';
import { RedisStreamsQueue } from '#core/queue/redisStreams';
import { streamDeadLetterKey, streamRetryKey } from '#core/queue/redisStreamsProtocol';
import { RedisStreamsWorker } from '#core/queue/redisStreamsWorker';

import { bounded } from '../fixtures/applicationOwnershipSupport';
import { startFullRedis } from '../helpers/fullRedis';
import { redisReachable, redisTest } from '../helpers/infrastructure';
import { withQueuePersistence } from '../helpers/queuePersistence';

const redisUrl = process.env.REDIS_URL?.trim() ?? '';

let full: Awaited<ReturnType<typeof startFullRedis>>;

beforeAll(async () => {
	if (redisReachable) {
		full = await startFullRedis(redisUrl);
	}
});

afterAll(() => full?.stop());

/** A queue with room, whose worker finds Redis full. `job` runs once per attempt. */
async function queueOnFullRedis(
	job: (payload: object, attempt: number | undefined, worker: RedisStreamsWorker) => void,
	work: (context: {
		readonly client: RedisClient;
		readonly keys: readonly [high: string, normal: string, low: string];
		readonly queue: RedisStreamsQueue;
		readonly worker: RedisStreamsWorker;
		readonly listFailed: () => Promise<readonly unknown[]>;
		readonly numbered: Job;
	}) => Promise<void>,
): Promise<void> {
	await withQueuePersistence(async ({ services }) => {
		const prefix = `full-redis-${crypto.randomUUID()}`;

		const keys = [`${prefix}:h`, `${prefix}:d`, `${prefix}:l`] as const;

		const registry = new JobRegistry();

		class Numbered extends Job {
			static override jobName = 'numbered';

			override async handle(payload: object, context?: { readonly attempt?: number }) {
				job(payload, context?.attempt, worker);
			}
		}

		registry.register('numbered', () => new Numbered());
		const client = new RedisClient(redisUrl);

		const queue = new RedisStreamsQueue(redisUrl, registry, [...keys]);

		const worker = new RedisStreamsWorker(full.url, services, registry, 0, keys, {
			maxAttempts: 3,
			backoffMs: 1,
		});

		try {
			await work({
				client,
				keys,
				queue,
				worker,
				listFailed: () => services.listRecent(),
				numbered: new Numbered(),
			});
		} finally {
			worker.close();
			queue.close();
			await client.del(
				...keys.flatMap((key) => [
					streamQueueKey(key),
					streamRetryKey(key),
					streamDeadLetterKey(key),
				]),
			);
			client.close();
		}
	});
}

const length = async (client: RedisClient, key: string) =>
	Number(await client.send('XLEN', [streamQueueKey(key)]));

redisTest('a full Redis refuses a new job', async () => {
	await withQueuePersistence(async () => {
		const registry = new JobRegistry();

		class Refused extends Job {
			static override jobName = 'refused';
			override async handle() {}
		}

		registry.register('refused', () => new Refused());
		const queue = new RedisStreamsQueue(full.url, registry);

		try {
			await expect(queue.dispatch(new Refused(), {})).rejects.toThrow('OOM');
		} finally {
			queue.close();
		}
	});
});

redisTest('a worker that starts on a full Redis runs every waiting job once', async () => {
	const ran: object[] = [];

	const jobs = Array.from({ length: 30 }, (_, n) => ({ n }));

	await queueOnFullRedis(
		(payload, _attempt, worker) => {
			ran.push(payload);

			if (ran.length === jobs.length) {
				worker.requestStop();
			}
		},
		async ({ client, keys, queue, worker, numbered }) => {
			for (const payload of jobs) {
				await queue.dispatch(numbered, payload);
			}

			await bounded(worker.run());
			expect(ran).toEqual(jobs);
			expect(await length(client, keys[1])).toBe(0);
			expect(worker.connectionMetrics()).toEqual({ outages: 0, unavailable: false });
		},
	);
});

redisTest(
	'a worker on a full Redis runs due retries, stores new ones and records a failure',
	async () => {
		const attempts: (number | undefined)[] = [];

		let retried = 0;

		await queueOnFullRedis(
			(payload, attempt) => {
				if ('retried' in payload) {
					retried++;

					return;
				}

				attempts.push(attempt);
				throw new Error('It never works.');
			},
			async ({ client, keys, queue, worker, listFailed, numbered }) => {
				await queue.dispatch(numbered, { fails: true });
				await client.send('ZADD', [
					streamRetryKey(keys[0]),
					'0',
					serializeQueueJobEnvelope({
						jobId: crypto.randomUUID(),
						name: 'numbered',
						payload: { retried: true },
						attempts: 1,
					}),
				]);
				const running = worker.run();

				await bounded(
					(async () => {
						while ((await listFailed()).length === 0) {
							await Bun.sleep(5);
						}
					})(),
				);
				worker.requestStop();
				await bounded(running);
				expect(retried).toBe(1);
				expect(attempts).toEqual([1, 2, 3]);
				expect(await listFailed()).toHaveLength(1);
				expect(await length(client, keys[0])).toBe(0);
				expect(await length(client, keys[1])).toBe(0);
				expect(Number(await client.send('ZCARD', [streamRetryKey(keys[1])]))).toBe(0);
			},
		);
	},
);

redisTest('a worker on a full Redis sets a message aside that it cannot read', async () => {
	await queueOnFullRedis(
		() => {
			throw new Error('No job may run.');
		},
		async ({ client, keys, worker }) => {
			await client.send('XADD', [streamQueueKey(keys[1]), '*', 'payload', 'unreadable']);
			expect(await worker.processNext()).toBe(true);
			expect(await length(client, keys[1])).toBe(0);
			expect(Number(await client.send('XLEN', [streamDeadLetterKey(keys[1])]))).toBe(1);
		},
	);
});

redisTest('a job that must not overlap still gets its lock on a full Redis', async () => {
	const locks = createJobLock({ redisUrl: full.url, app: `full-redis-${crypto.randomUUID()}` });

	try {
		expect(
			await locks.lock('report', 5000, async () => {
				expect(await locks.lock('report', 5000, async () => {})).toEqual({ acquired: false });

				return 'done';
			}),
		).toEqual({ acquired: true, value: 'done' });
	} finally {
		locks.close();
	}
});

redisTest('rate limits count, refuse and refund on a full Redis', async () => {
	const store = createRedisThrottleStore({ redisUrl: full.url });

	const limit = { scope: 'admission', maxAttempts: 2, decaySeconds: 5 };

	const [counter, window] = [crypto.randomUUID(), crypto.randomUUID()];

	const reserve = async () => (await store.reserve?.(window, limit)) ?? 'unavailable';

	try {
		expect(await store.attempt(counter, limit)).toBe('allowed');
		expect(await store.attempt(counter, limit)).toBe('allowed');
		expect(await store.attempt(counter, limit)).toBe('limited');

		await reserve();
		const refund = await reserve();

		expect(await reserve()).toBe('limited');

		if (typeof refund === 'string') {
			throw new Error(`The second reservation was ${refund}.`);
		}

		await refund();
		expect(await reserve()).toBeFunction();
		expect(await reserve()).toBe('limited');
	} finally {
		store.dispose();
	}
});
