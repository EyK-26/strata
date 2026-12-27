import { afterEach, beforeEach, describe, expect, jest, spyOn, test } from 'bun:test';

import { RedisClient } from 'bun';

import { runWithLogger } from '#core/logging/logger';
import { Job, type JobContext } from '#core/queue/index';
import { JobRegistry } from '#core/queue/jobRegistry';
import { streamQueueKey } from '#core/queue/redisQueueKeys';
import { RedisStreamsQueue } from '#core/queue/redisStreams';
import { streamDeadLetterKey, streamRetryKey } from '#core/queue/redisStreamsProtocol';
import { RedisStreamsWorker } from '#core/queue/redisStreamsWorker';
import { ResilientQueue } from '#core/queue/resilientQueue';

import { bounded, deferred } from '../fixtures/applicationOwnershipSupport';
import { defined } from '../helpers/defined';
import {
	type createQueuePersistenceFixture,
	withQueuePersistence,
} from '../helpers/queuePersistence';

/** The time limit of a job, `defineJob({ timeoutMs })`, over every queue driver. */
type Persistence = Awaited<ReturnType<typeof createQueuePersistenceFixture>>;

const url = process.env.REDIS_URL ?? 'redis://localhost:6379';

const LIMIT_MS = 1000;

/** Long enough that no heartbeat falls into the time a test advances. */
const VISIBILITY_MS = 3_600_000;

interface Driver {
	/** Dispatches the job and settles when no attempt of it is left to run. */
	run(job: Job): Promise<void>;
	close(): Promise<void>;
}

const drivers: Record<string, (persistence: Persistence, registry: JobRegistry) => Driver> = {
	sync(persistence, registry) {
		const queue = new ResilientQueue(persistence.services, registry);

		return { run: (job) => queue.dispatch(job, {}), close: () => queue.close() };
	},
	redis(persistence, registry) {
		const prefix = `job-time-limit-${crypto.randomUUID()}`;

		const keys = [`${prefix}:h`, `${prefix}:d`, `${prefix}:l`] as const;

		const queue = new RedisStreamsQueue(url, registry, keys);

		const worker = new RedisStreamsWorker(
			url,
			persistence.services,
			registry,
			0,
			keys,
			undefined,
			VISIBILITY_MS,
		);

		return {
			async run(job) {
				await queue.dispatch(job, {});

				while (await worker.processNext()) {
					// The next attempt.
				}
			},
			async close() {
				worker.close();
				queue.close();
				const client = new RedisClient(url);

				for (const key of keys) {
					await client.del(streamQueueKey(key), streamRetryKey(key), streamDeadLetterKey(key));
				}

				client.close();
			},
		};
	},
};

let warnings: Array<{ message: string; fields: unknown }>;

/** Runs `work` with a logger that keeps its warnings. */
const watched = <T>(work: () => Promise<T>): Promise<T> =>
	runWithLogger(
		{
			debug() {},
			info() {},
			error() {},
			warn(message, fields) {
				warnings.push({ message, fields });
			},
		},
		work,
	);

beforeEach(() => {
	warnings = [];
	jest.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
});
afterEach(() => {
	jest.useRealTimers();
});

for (const [name, open] of Object.entries(drivers)) {
	describe(`job time limit: ${name} driver`, () => {
		test('an attempt past its limit fails even when its handler returns, and the next waits for that', async () => {
			await withQueuePersistence(async (persistence) => {
				const registry = new JobRegistry();

				const driver = open(persistence, registry);

				const contexts: JobContext[] = [];

				const started = [deferred(), deferred()] as const;

				const ended = deferred();

				let running = 0;

				class Stubborn extends Job {
					override readonly timeoutMs = LIMIT_MS;
					override readonly maxAttempts = 2;
					override readonly backoffMs = 0;

					async handle(_payload: object, context?: JobContext) {
						expect(running++).toBe(0);
						contexts.push(defined(context));
						started[contexts.length - 1]?.resolve();

						if (contexts.length === 1) {
							await ended.promise;
						}

						running--;
					}
				}

				registry.register('stubborn', () => new Stubborn());

				try {
					const run = watched(() => driver.run(registry.track('stubborn', new Stubborn())));

					await bounded(started[0].promise);
					const [first] = contexts;

					jest.advanceTimersByTime(LIMIT_MS - 1);
					expect(first?.signal.aborted).toBe(false);
					jest.advanceTimersByTime(1);
					expect(String(first?.signal.reason)).toBe(
						'QueueJobTimeoutError: Job "stubborn" exceeded its time limit of 1000 ms.',
					);

					// Time for a second attempt to start, had the first not held it back.
					for (let turn = 0; turn < 5; turn++) {
						await persistence.services.listRecent();
						await new Promise((resolve) => setImmediate(resolve));
					}

					expect(contexts).toHaveLength(1);
					jest.advanceTimersByTime(4999);
					expect(warnings).toEqual([]);
					jest.advanceTimersByTime(1);
					jest.advanceTimersByTime(60_000);
					expect(warnings).toEqual([
						{
							message: 'Queue job still runs after its time limit',
							fields: {
								jobName: 'stubborn',
								jobId: defined(first).jobId,
								attempt: 1,
								timeoutMs: LIMIT_MS,
							},
						},
					]);

					ended.resolve();
					await bounded(started[1].promise);
					await bounded(run);
					expect(contexts.map((context) => [context.jobId, context.attempt])).toEqual([
						[defined(first).jobId, 1],
						[defined(first).jobId, 2],
					]);
					expect(contexts[1]?.signal.aborted).toBe(false);
					expect(await persistence.services.listRecent()).toEqual([]);
				} finally {
					ended.resolve();
					await driver.close();
				}
			});
		});

		test('the running statement is cancelled and the failure names the limit', async () => {
			await withQueuePersistence(async (persistence) => {
				const registry = new JobRegistry();

				const driver = open(persistence, registry);

				let thrown: unknown;

				class Slow extends Job {
					override readonly timeoutMs = LIMIT_MS;
					override readonly maxAttempts = 1;

					async handle(_payload: object, context?: JobContext) {
						try {
							await context?.database?.execute({ text: 'SELECT pg_sleep(600)', params: [] });
						} catch (error) {
							thrown = error;
							throw error;
						}
					}
				}

				registry.register('slow', () => new Slow());

				const sleeping = async () => {
					const rows = await persistence.run((database) =>
						database.execute<{ pid: number }>({
							text: "SELECT pid FROM pg_stat_activity WHERE datname = current_database() AND wait_event = 'PgSleep'",
							params: [],
						}),
					);

					return rows.length;
				};

				try {
					const run = watched(() => driver.run(registry.track('slow', new Slow())));

					while ((await sleeping()) === 0) {
						// The statement is on its way to PostgreSQL.
					}

					jest.advanceTimersByTime(LIMIT_MS);
					await bounded(run);
					expect(thrown).toBeInstanceOf(Error);
					expect(await sleeping()).toBe(0);
					const [failure, ...others] = await persistence.services.listRecent();

					expect(others).toEqual([]);
					expect(failure?.exception).toStartWith(
						'Job handler failed\nQueueJobTimeoutError: Job "slow" exceeded its time limit of 1000 ms.',
					);
					expect(warnings).toEqual([]);
				} finally {
					await driver.close();
				}
			});
		});
	});
}

test('a worker names an attempt without a time limit once, after ten visibility windows', async () => {
	await withQueuePersistence(async (persistence) => {
		const visibilityMs = 30_000;

		const key = `job-long-running-${crypto.randomUUID()}`;

		const registry = new JobRegistry();

		const queue = new RedisStreamsQueue(url, registry, [`${key}:h`, key, `${key}:l`]);

		const worker = new RedisStreamsWorker(
			url,
			persistence.services,
			registry,
			0,
			[key],
			undefined,
			visibilityMs,
		);

		const started = deferred();

		const release = deferred();

		let jobId = '';

		class Long extends Job {
			async handle(_payload: object, context?: JobContext) {
				jobId = defined(context).jobId;
				started.resolve();
				await release.promise;
			}
		}

		registry.register('long', () => new Long());

		let elapsed = 0;

		const clock = spyOn(performance, 'now').mockImplementation(() => elapsed);

		const client = Object.getOwnPropertyDescriptor(worker, 'client')?.value as RedisClient;

		const send = spyOn(client, 'send');

		/** Moves time by one heartbeat and lets Redis confirm the lease. */
		const beat = async () => {
			elapsed += visibilityMs / 3;
			jest.advanceTimersByTime(visibilityMs / 3);
			await send.mock.results.at(-1)?.value;
			await new Promise((resolve) => setImmediate(resolve));
		};

		try {
			await queue.dispatch(registry.track('long', new Long()), {});
			const run = watched(() => worker.processNext());

			await bounded(started.promise);

			for (let beats = 1; beats < 30; beats++) {
				await beat();
			}

			expect(warnings).toEqual([]);
			await beat();
			await beat();
			expect(warnings).toEqual([
				{
					message: 'Queue job without a time limit still runs',
					fields: { jobName: 'long', jobId, attempt: 1 },
				},
			]);
			release.resolve();
			expect(await bounded(run)).toBe(true);
			expect(await client.send('XLEN', [streamQueueKey(key)])).toBe(0);
		} finally {
			release.resolve();
			clock.mockRestore();
			send.mockRestore();
			worker.close();
			queue.close();
		}
	});
});
