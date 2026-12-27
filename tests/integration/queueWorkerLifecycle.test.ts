import { afterAll, afterEach, beforeAll, describe, expect, mock, test } from 'bun:test';

import { Job } from '#core/queue/index';
import { serializeQueueJobEnvelope } from '#core/queue/jobEnvelope';
import { JobRegistry } from '#core/queue/jobRegistry';

const jobRegistry = new JobRegistry();

import { RedisClient } from 'bun';

import { streamQueueKey } from '#core/queue/redisQueueKeys';
import {
	ensureStreamGroup,
	STREAM_GROUP,
	streamDeadLetterKey,
	streamRetryKey,
	updateStreamReservation,
} from '#core/queue/redisStreamsProtocol';
import { RedisStreamsWorker } from '#core/queue/redisStreamsWorker';

import { createQueuePersistenceFixture } from '../helpers/queuePersistence';
import { reserveStreamJob } from '../helpers/redisStreams';

let persistence: Awaited<ReturnType<typeof createQueuePersistenceFixture>>;

beforeAll(async () => {
	persistence = await createQueuePersistenceFixture();
});
afterAll(async () => {
	expect((await persistence.close()).successful).toBe(true);
});

afterAll(() => {
	mock.restore();
});

test('a job keeps its worker signal through reservation settlement after service teardown', async () => {
	const controller = new AbortController();

	let delivered: AbortSignal | undefined;

	await persistence.services.runAttempt(
		{ name: 'lease.contract', payload: {} },
		{ jobId: 'reservation', signal: controller.signal },
		async (attempt, execution) => {
			expect(execution?.kind).toBe('job');
			expect(attempt.signal).toBe(controller.signal);
			delivered = attempt.signal;
		},
	);

	const reason = new Error('Lease expired during settlement');

	controller.abort(reason);
	expect(delivered?.reason).toBe(reason);
});

describe('RedisStreamsWorker lifecycle', () => {
	const redisUrl = `${process.env.REDIS_URL ?? 'redis://localhost:6379'}/15`;

	const prefix = `worker-lifecycle-${crypto.randomUUID()}`;

	const keys = ['high', 'default', 'low'].map((name) => `${prefix}:${name}`) as [
		string,
		string,
		string,
	];

	const workers: RedisStreamsWorker[] = [];

	const clients: RedisClient[] = [];

	afterEach(async () => {
		for (const worker of workers.splice(0)) {
			worker.close();
		}

		for (const client of clients.splice(0)) {
			client.close();
		}

		await clearQueueKeys();
	});

	async function clearQueueKeys(): Promise<void> {
		const client = new RedisClient(redisUrl);

		for (const key of keys) {
			await client.del(streamQueueKey(key), streamDeadLetterKey(key), streamRetryKey(key));
		}

		client.close();
	}

	test('requestStop exits the run loop', async () => {
		const worker = new RedisStreamsWorker(
			'redis://invalid',
			persistence.services,
			jobRegistry,
			1,
			keys,
		);

		workers.push(worker);

		worker.requestStop();

		await worker.run();

		expect(worker.isRunning()).toBe(false);
	});

	test('processNext runs a job from the high priority queue', async () => {
		const messages: string[] = [];

		class EchoJob extends Job<{ message: string }> {
			override async handle(payload: { message: string }): Promise<void> {
				messages.push(payload.message);
				const pending = (await client.send('XPENDING', [
					streamQueueKey(keys[0]),
					STREAM_GROUP,
				])) as [number, ...unknown[]];

				expect(Number(pending[0])).toBe(1);
			}
		}

		const echoJob = new EchoJob();

		jobRegistry.register('test.redis.echo', () => echoJob);
		jobRegistry.track('test.redis.echo', echoJob);

		const client = new RedisClient(redisUrl);

		clients.push(client);
		await clearQueueKeys();
		await client.send('XADD', [
			streamQueueKey(keys[0]),
			'*',
			'payload',
			serializeQueueJobEnvelope({
				jobId: crypto.randomUUID(),
				name: 'test.redis.echo',
				payload: { message: 'from-redis' },
				attempts: 0,
			}),
		]);

		const worker = new RedisStreamsWorker(redisUrl, persistence.services, jobRegistry, 1, keys);

		workers.push(worker);

		await expect(worker.processNext()).resolves.toBe(true);
		expect(messages).toEqual(['from-redis']);
		expect(Number(await client.send('XLEN', [streamQueueKey(keys[0])]))).toBe(0);
		client.close();
	});

	test('processNext returns false when no jobs are available', async () => {
		await clearQueueKeys();

		const worker = new RedisStreamsWorker(redisUrl, persistence.services, jobRegistry, 1, keys);

		workers.push(worker);

		await expect(worker.processNext()).resolves.toBe(false);
	}, 10000);

	test('processNext logs a failed job once', async () => {
		const errorLogs: unknown[][] = [];

		const originalConsoleError = console.error;

		console.error = (...args: unknown[]) => {
			errorLogs.push(args);
		};

		try {
			class FailingJob extends Job<Record<string, never>> {
				override readonly maxAttempts = 1;

				override async handle(): Promise<void> {
					throw new Error('boom');
				}
			}

			const failingJob = new FailingJob();

			jobRegistry.register('test.redis.fail', () => failingJob);
			jobRegistry.track('test.redis.fail', failingJob);

			const client = new RedisClient(redisUrl);

			clients.push(client);
			await clearQueueKeys();
			const jobId = `${streamQueueKey(keys[0])}/${crypto.randomUUID()}`;

			await client.send('XADD', [
				streamQueueKey(keys[0]),
				'*',
				'payload',
				serializeQueueJobEnvelope({ jobId, name: 'test.redis.fail', payload: {}, attempts: 0 }),
			]);

			const worker = new RedisStreamsWorker(redisUrl, persistence.services, jobRegistry, 1, keys);

			workers.push(worker);

			await expect(worker.processNext()).resolves.toBe(true);
			const failures = errorLogs
				.map(([line]) => JSON.parse(String(line)))
				.filter((entry) => entry.message === 'Queue job failed');

			expect(failures).toHaveLength(1);
			expect(failures[0]).toMatchObject({
				level: 'error',
				channel: 'app',
				message: 'Queue job failed',
				timestamp: expect.any(String),
				jobName: 'test.redis.fail',
				jobId,
				attempt: 1,
				nextDelayMs: null,
			});
			expect(failures[0]).not.toHaveProperty('error');
			expect(JSON.stringify(failures)).not.toContain('boom');
			const recorded = (await persistence.services.listRecent()).find(
				(entry) => entry.job_name === 'test.redis.fail',
			);

			expect(recorded).toBeDefined();
			expect(recorded?.job_id).toBe(jobId);
			expect(recorded?.exception).toContain('boom');
			expect(Number(await client.send('XLEN', [streamQueueKey(keys[0])]))).toBe(0);
		} finally {
			console.error = originalConsoleError;
		}
	});

	test('processNext records a job this worker does not know under its own name', async () => {
		const originalConsoleError = console.error;

		console.error = () => {};

		try {
			const client = new RedisClient(redisUrl);

			clients.push(client);
			await clearQueueKeys();
			await client.send('XADD', [
				streamQueueKey(keys[0]),
				'*',
				'payload',
				serializeQueueJobEnvelope({
					jobId: crypto.randomUUID(),
					name: 'missing.job',
					payload: { n: 1 },
					attempts: 0,
				}),
			]);

			const before = (await persistence.services.listRecent()).length;

			const worker = new RedisStreamsWorker(redisUrl, persistence.services, jobRegistry, 1, keys);

			workers.push(worker);

			await expect(worker.processNext()).resolves.toBe(true);
			expect(Number(await client.send('XLEN', [streamDeadLetterKey(keys[0])]))).toBe(0);
			expect(Number(await client.send('XLEN', [streamQueueKey(keys[0])]))).toBe(0);

			const failures = await persistence.services.listRecent();

			expect(failures).toHaveLength(before + 1);
			expect(failures[0]).toMatchObject({ job_name: 'missing.job', payload: { n: 1 } });
			expect(failures[0]?.exception).toContain('Unknown job "missing.job".');
		} finally {
			console.error = originalConsoleError;
		}
	});

	test('reclaims expired pending work while a fresh reservation retains its owner', async () => {
		await clearQueueKeys();
		const client = new RedisClient(redisUrl);

		try {
			await ensureStreamGroup(client, keys[0]);
			await client.send('XADD', [
				streamQueueKey(keys[0]),
				'*',
				'payload',
				serializeQueueJobEnvelope({
					jobId: crypto.randomUUID(),
					name: 'missing.job',
					payload: {},
					attempts: 0,
				}),
			]);
			const { reservation } = await reserveStreamJob(client, keys[0], 'first', '0-0', 60_000);

			expect(reservation).not.toBeNull();

			if (!reservation) {
				throw new Error('Expected pending reservation');
			}

			expect(
				(await reserveStreamJob(client, keys[0], 'second', '0-0', 60_000)).reservation,
			).toBeNull();
			await client.send('XCLAIM', [
				streamQueueKey(keys[0]),
				STREAM_GROUP,
				'first',
				'0',
				reservation.id,
				'IDLE',
				'120000',
			]);
			const { reservation: reclaimed } = await reserveStreamJob(
				client,
				keys[0],
				'second',
				'0-0',
				60_000,
			);

			expect(reclaimed?.id).toBe(reservation.id);
			expect(reclaimed?.owner).toBe('second');
			expect(await updateStreamReservation(client, keys[0], reservation, 'ack')).toBe(false);

			if (!reclaimed) {
				throw new Error('Expected reclaimed reservation');
			}

			expect(await updateStreamReservation(client, keys[0], reclaimed, 'ack')).toBe(true);
		} finally {
			client.close();
			await clearQueueKeys();
		}
	});
});
