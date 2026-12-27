import { describe, expect, jest, spyOn, test } from 'bun:test';
import { join } from 'node:path';

import { type QueueCommandApplication, queueRetryCommand } from '#cli/queueFailed';
import { createQueueQuarantineCommands } from '#cli/queueQuarantine';
import { createProductionQueue, createQueueWorker } from '#core/queue/createAppQueue';
import { Job, type JobContext } from '#core/queue/index';
import { JobRegistry } from '#core/queue/jobRegistry';
import { createRedisQueueQuarantine } from '#core/queue/queueQuarantine';

const jobRegistry = new JobRegistry();

import { listen, RedisClient, SQL } from 'bun';

import { Logger, runWithLogger } from '#core/logging/logger';
import type { QueueServices } from '#core/queue/queueServices';
import {
	RedisStreamsQueue,
	RedisStreamsWorker,
	STREAM_GROUP,
	streamDeadLetterKey,
	streamQueueKey,
	updateStreamReservation,
} from '#core/queue/redisQueue';

import { resolveQueueRuntimeConfig } from '../../src/core/queue/queueConfig';
import {
	cancelStreamJob,
	ensureStreamGroup,
	pollStreamPriorities,
	readStreamTime,
	scheduleStreamRetry,
	streamControlKey,
	streamRetryKey,
} from '../../src/core/queue/redisStreams';
import { bounded } from '../fixtures/applicationOwnershipSupport';
import { queueDepth } from '../helpers/queueDepth';
import { createQueuePersistenceFixture, overrideQueueRecorder } from '../helpers/queuePersistence';
import { promoteStreamRetries, reserveStreamJob } from '../helpers/redisStreams';
import { restoreEnvVar } from '../helpers/restoreEnv';

const redisUrl = process.env.REDIS_URL?.trim() ?? '';

const FIXTURE_VISIBILITY_MS = 200;

function createFixtureWorker(
	redisUrl: string,
	services: ConstructorParameters<typeof RedisStreamsWorker>[1],
	registry: JobRegistry,
	timeoutSeconds: number,
	queueKeys: readonly string[],
): RedisStreamsWorker {
	return new RedisStreamsWorker(
		redisUrl,
		services,
		registry,
		timeoutSeconds,
		queueKeys,
		undefined,
		FIXTURE_VISIBILITY_MS,
	);
}

function required<T>(value: T | undefined): T {
	if (value === undefined) {
		throw new Error('Missing test fixture value');
	}

	return value;
}

async function fixture(
	run: (
		client: RedisClient,
		keys: [string, string, string],
		failedJobs: QueueServices,
		persistence: Awaited<ReturnType<typeof createQueuePersistenceFixture>>,
	) => Promise<void>,
) {
	const previousPrefix = process.env.APP_KEY_PREFIX;

	process.env.APP_KEY_PREFIX = `streams-test-${crypto.randomUUID()}`;
	const keys: [string, string, string] = [...resolveQueueRuntimeConfig(process.env).queueKeys];

	const client = new RedisClient(redisUrl);

	const persistence = await createQueuePersistenceFixture();

	try {
		await run(client, keys, persistence.services, persistence);
	} finally {
		for (const key of keys) {
			await client.del(
				key,
				streamQueueKey(key),
				streamDeadLetterKey(key),
				streamRetryKey(key),
				`${key}:started`,
			);
		}

		for (const key of keys) {
			let cursor = '0';

			do {
				const response = (await client.send('SCAN', [
					cursor,
					'MATCH',
					`${streamQueueKey(key)}:control:*`,
					'COUNT',
					'100',
				])) as [string, string[]];

				cursor = response[0];

				if (response[1].length) {
					await client.del(...response[1]);
				}
			} while (cursor !== '0');
		}

		client.close();
		const result = await persistence.close();

		expect(result.successful).toBe(true);
		restoreEnvVar('APP_KEY_PREFIX', previousPrefix);
	}
}

function tracked(job: Job): string {
	const name = `test.streams.${crypto.randomUUID()}`;

	jobRegistry.register(name, () => job);
	jobRegistry.track(name, job);

	return name;
}

async function entries(client: RedisClient, key: string): Promise<Array<[string, string[]]>> {
	return (await client.send('XRANGE', [streamQueueKey(key), '-', '+'])) as Array<
		[string, string[]]
	>;
}

async function agePending(client: RedisClient, key: string, idleMs = 10_000) {
	const pending = (await client.send('XPENDING', [
		streamQueueKey(key),
		STREAM_GROUP,
		'-',
		'+',
		'1',
	])) as Array<[string, string, number, number]>;

	const entry = pending[0];

	if (!entry) {
		throw new Error('Expected a pending entry');
	}

	await client.send('XCLAIM', [
		streamQueueKey(key),
		STREAM_GROUP,
		entry[1],
		'0',
		entry[0],
		'IDLE',
		String(idleMs),
		'JUSTID',
	]);
}

async function pendingIdleMs(client: RedisClient, key: string): Promise<number> {
	const [entry] = (await client.send('XPENDING', [
		streamQueueKey(key),
		STREAM_GROUP,
		'IDLE',
		'0',
		'-',
		'+',
		'1',
	])) as Array<[string, string, number, number]>;

	return required(entry)[2];
}

/**
 * Take over the Streams heartbeat timers, so the test fires each heartbeat itself instead of
 * racing a real interval. Each tick fires every live heartbeat twice in one turn: a renewal
 * already in flight must absorb the second call.
 */
function manualHeartbeats() {
	const callbacks = new Map<unknown, () => void>();

	const nativeSetInterval = globalThis.setInterval;

	const cleared = spyOn(globalThis, 'clearInterval');

	globalThis.setInterval = (...input: Parameters<typeof nativeSetInterval>) => {
		const [callback, delay, ...args] = input;

		if (delay !== Math.floor(FIXTURE_VISIBILITY_MS / 3)) {
			return nativeSetInterval(callback, delay, ...args);
		}

		const handle = nativeSetInterval(() => {}, 2_147_483_647);

		callbacks.set(handle, () => callback(...args));

		return handle;
	};

	return {
		tick() {
			for (const [id] of cleared.mock.calls) {
				callbacks.delete(id);
			}

			for (const callback of [...callbacks.values()]) {
				callback();
				callback();
			}
		},
		restore() {
			globalThis.setInterval = nativeSetInterval;
			cleared.mockRestore();
		},
	};
}

/** Count a worker's renewal requests and replies on its own native connection. */
function observeRenewals(worker: RedisStreamsWorker) {
	const connection = Object.getOwnPropertyDescriptor(worker, 'client')?.value;

	if (!(connection instanceof RedisClient)) {
		throw new Error('Missing native Redis worker client');
	}

	const send = connection.send.bind(connection);

	const inflight = new Set<Promise<unknown>>();

	const replies: unknown[] = [];

	let requests = 0;

	const spy = spyOn(connection, 'send').mockImplementation((command, args) => {
		const reply = send(command, args);

		const settled = reply.then(
			(value) => value,
			(error: unknown) => error,
		);

		inflight.add(settled);
		void settled.then(() => inflight.delete(settled));

		if (command === 'EVAL' && args[9] === 'renew') {
			requests++;
			void settled.then((value) => replies.push(value));
		}

		return reply;
	});

	return {
		get requests() {
			return requests;
		},
		replies,
		/** Wait until the worker's commands have settled and their continuations have run. */
		async quiet() {
			// A settled command can start the next one (a renewal that a tick deferred), so wait
			// until a turn of the event loop leaves nothing in flight.
			do {
				while (inflight.size) {
					await Promise.all(inflight);
				}

				await new Promise<void>((resolve) => setImmediate(resolve));
			} while (inflight.size);
		},
		restore() {
			spy.mockRestore();
		},
	};
}

/**
 * Age the held entry and fire the heartbeat twice in a row. The second tick must not overlap
 * the first renewal: exactly one is sent at once, and the deferred one follows when it settles.
 * Both must be accepted by Redis and reset the aged lease. A worker that stopped renewing fails
 * at the request count.
 */
async function renewAgedLease(
	client: RedisClient,
	key: string,
	heartbeats: ReturnType<typeof manualHeartbeats>,
	renewals: ReturnType<typeof observeRenewals>,
) {
	await renewals.quiet();
	const aged = Math.floor(FIXTURE_VISIBILITY_MS / 2);

	await agePending(client, key, aged);
	const before = renewals.requests;

	heartbeats.tick();
	expect(renewals.requests).toBe(before + 1);
	await renewals.quiet();
	expect(renewals.requests).toBe(before + 2);
	expect(renewals.replies.slice(-2)).toEqual([1, 1]);
	expect(await pendingIdleMs(client, key)).toBeLessThan(aged);
}

/** A real Bun SQL connection-refused failure, from a loopback port that no longer listens. */
async function refusedSqlError(): Promise<unknown> {
	const peer = listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } });

	const port = peer.port;

	peer.stop(true);
	const sql = new SQL({
		url: `postgres://synthetic:synthetic-db-password@127.0.0.1:${port}/db`,
		connectionTimeout: 2,
	});

	try {
		return await sql`SELECT 1`.then(
			() => {
				throw new Error('Expected a refused connection');
			},
			(error: unknown) => error,
		);
	} finally {
		await sql.close({ timeout: 0 });
	}
}

/** Collect the JSON lines a worker writes at the default `info` level. */
function captureLogs() {
	const lines: string[] = [];

	const logger = new Logger('queue', {
		level: 'info',
		sink: { write: (line: string) => void lines.push(line) },
	});

	return {
		logger,
		lines,
		records: () => lines.map((line) => JSON.parse(line) as Record<string, unknown>),
	};
}

describe.skipIf(!redisUrl)('Redis Streams queue recovery', () => {
	for (const terminal of ['handler', 'cancelled', 'expired'] as const) {
		test(`bounds redelivery when SQL cannot store a terminal ${terminal} failure`, async () => {
			await fixture(async (client, keys, services, persistence) => {
				let attempts = 0;

				const job = new (class extends Job {
					override readonly maxAttempts = 1;
					async handle() {
						attempts++;
						throw new Error('ordinary job failure');
					}
				})();

				const name = tracked(job);

				const queue = new RedisStreamsQueue(redisUrl, jobRegistry, keys);

				const quarantine = createRedisQueueQuarantine({ redisUrl, keys });

				const key = keys[1];

				const canWrite = (allowed: boolean) =>
					persistence.run((database) =>
						database.execute({
							text: allowed
								? 'ALTER TABLE failed_job DROP CONSTRAINT test_recovery_write_failure'
								: 'ALTER TABLE failed_job ADD CONSTRAINT test_recovery_write_failure CHECK (false) NOT VALID',
							params: [],
						}),
					);

				try {
					const enqueue = async () => {
						if (terminal === 'expired') {
							await client.send('XADD', [
								streamQueueKey(key),
								'*',
								'payload',
								JSON.stringify({
									name,
									jobId: `${streamQueueKey(key)}/${crypto.randomUUID()}`,
									attempts: 0,
									payload: {},
									deadlineAtMs: 1,
								}),
							]);
						} else {
							const id = await queue.enqueue(job, {}, { cancellable: terminal === 'cancelled' });

							if (terminal === 'cancelled') {
								expect(await queue.cancel(id)).toBe(true);
							}
						}
					};

					const delivery = async (storageRejection = false) => {
						const worker = createFixtureWorker(redisUrl, services, jobRegistry, 0, [key]);

						try {
							if (storageRejection) {
								await expect(worker.processNext()).rejects.toThrow(
									'Value violates a database constraint.',
								);
							} else {
								expect(await worker.processNext()).toBe(true);
							}
						} finally {
							worker.close();
						}
					};

					await canWrite(false);
					await enqueue();
					const original = required((await entries(client, key))[0]);

					for (let count = 1; count <= 5; count++) {
						if (count > 1) {
							await agePending(client, key);
						}

						await delivery(terminal !== 'handler' && count < 5);
						expect(await services.listRecent()).toEqual([]);

						if (count < 5) {
							expect(await entries(client, key)).toEqual([original]);
							expect(await quarantine.list()).toEqual([]);
						}
					}

					expect(await entries(client, key)).toEqual([]);
					const [instance] = await quarantine.list();

					expect(instance).toMatchObject({
						reason: 'QUEUE_FAILURE_STORAGE_UNAVAILABLE',
						payload: original[1][1],
					});
					expect(attempts).toBe(terminal === 'handler' ? 5 : 0);

					await enqueue();
					await delivery(terminal !== 'handler');
					await canWrite(true);
					await agePending(client, key);
					await delivery();
					expect(await services.listRecent()).toHaveLength(1);
					expect(await entries(client, key)).toEqual([]);
					expect(await quarantine.list()).toHaveLength(1);

					// Storage is back. A recovery stopped after its write keeps the entry, and the
					// next one reuses the same row, so the bounded job is recorded exactly once.
					await expect(
						quarantine.recoverStorageUnavailable({
							admit: services.admit,
							recordFailure: async (input) => {
								await services.recordFailure(input);
								throw new Error('stopped before deletion');
							},
						}),
					).rejects.toThrow('stopped before deletion');
					expect(await quarantine.list()).toHaveLength(1);

					const stored = JSON.parse(required(original[1][1])) as { jobId?: string };

					const jobId = stored.jobId ?? `${streamQueueKey(key)}/${original[0]}`;

					const held = required(
						(await services.listRecent()).find((record) => record.job_id === jobId),
					);

					// The operator commands, as `strata queue:retry` and `queue:recover-quarantined` run them.
					const boot = async () =>
						({
							application: { stop: async () => ({ successful: true }) },
							queueServices: services,
							queueCapabilities: queue.capabilities,
							registry: jobRegistry,
						}) as unknown as QueueCommandApplication;

					const openQuarantine = () => createRedisQueueQuarantine({ redisUrl, keys });

					const [heldEntry] = await quarantine.list();

					// Replaying the row now would let the next recovery record and run it again.
					await expect(queueRetryCommand(String(held.id), boot, openQuarantine)).rejects.toThrow(
						`Failed job #${held.id} is still held in queue quarantine as ${required(heldEntry).id}. Run queue:recover-quarantined --force to finish its recovery, then retry it.`,
					);
					expect(await entries(client, key)).toEqual([]);
					expect(await services.listRecent()).toHaveLength(2);

					const log = spyOn(console, 'log').mockImplementation(() => undefined);

					try {
						await createQueueQuarantineCommands(
							openQuarantine,
							boot,
						).queueRecoverQuarantinedCommand('--force');
						expect(log).toHaveBeenCalledWith('Recorded 1 quarantined message(s) as failed jobs.');
					} finally {
						log.mockRestore();
					}

					expect(await quarantine.list()).toEqual([]);
					expect(await quarantine.recoverStorageUnavailable(services)).toEqual({
						recovered: 0,
						retained: [],
					});

					const records = await services.listRecent();

					expect(records).toHaveLength(2);
					const recovered = required(records.find((record) => record.job_id === jobId));

					expect(recovered).toMatchObject({
						id: held.id,
						job_name: name,
						payload: {},
						exception:
							'Failure storage was unavailable through the Streams delivery limit; recovered from queue quarantine.',
					});

					// Once recovery has finished, queue:retry replays the record with its identity.
					const retryLog = spyOn(console, 'log').mockImplementation(() => undefined);

					try {
						await queueRetryCommand(String(recovered.id), boot, openQuarantine);
						expect(retryLog).toHaveBeenCalledWith(`Enqueued failed job #${recovered.id}.`);
					} finally {
						retryLog.mockRestore();
					}

					expect(await services.listRecent()).toHaveLength(1);
					const replayedEntries = await entries(client, key);

					expect(replayedEntries).toHaveLength(1);
					const [replayed] = replayedEntries;

					expect(JSON.parse(required(required(replayed)[1][1]))).toEqual({
						name,
						payload: {},
						attempts: 0,
						jobId,
					});
				} finally {
					quarantine.close();
					queue.close();
				}
			});
		});
	}

	test.each(['the stream was deleted', 'the group was destroyed'])(
		'a worker recreates its consumer group when %s',
		async (how) => {
			await fixture(async (client, keys, services) => {
				const ran: unknown[] = [];

				const job = new (class extends Job {
					async handle(payload: object) {
						ran.push(payload);
					}
				})();

				tracked(job);

				const queue = new RedisStreamsQueue(redisUrl, jobRegistry, keys);

				const key = keys[1];

				const worker = createFixtureWorker(redisUrl, services, jobRegistry, 0, [key]);

				try {
					await queue.enqueue(job, { n: 1 });
					expect(await worker.processNext()).toBe(true);

					if (how === 'the stream was deleted') {
						// The next publish creates the stream again, without the group.
						await client.send('DEL', [streamQueueKey(key)]);
						await queue.enqueue(job, { n: 2 });
					} else {
						await queue.enqueue(job, { n: 2 });
						await client.send('XGROUP', ['DESTROY', streamQueueKey(key), STREAM_GROUP]);
					}

					// The call that finds the group missing says so; the next one creates it.
					await expect(worker.processNext()).rejects.toThrow('NOGROUP');
					expect(await worker.processNext()).toBe(true);
					expect(ran).toEqual([{ n: 1 }, { n: 2 }]);
				} finally {
					worker.close();
					queue.close();
				}
			});
		},
	);

	test('a running worker ends a job before its recreated group delivers it again', async () => {
		await fixture(async (client, keys, services) => {
			let running = 0;

			let most = 0;

			let starts = 0;

			const first = Promise.withResolvers<void>();

			const second = Promise.withResolvers<void>();

			const job = new (class extends Job {
				async handle(_payload: object, context?: JobContext) {
					starts++;
					running++;
					most = Math.max(most, running);

					try {
						if (starts > 1) {
							second.resolve();

							return;
						}

						first.resolve();
						const aborted = new Promise<void>((resolve) =>
							context?.signal.addEventListener('abort', () => resolve(), { once: true }),
						);

						// A second copy beside this one releases it too, so that the test ends.
						await Promise.race([aborted, second.promise]);
						context?.signal.throwIfAborted();
					} finally {
						running--;
					}
				}
			})();

			tracked(job);

			const queue = new RedisStreamsQueue(redisUrl, jobRegistry, keys);

			const key = keys[1];

			// The lease outlasts the test: only the poll of the free slot finds the group missing.
			const worker = new RedisStreamsWorker(
				redisUrl,
				services,
				jobRegistry,
				0.05,
				[key],
				undefined,
				60_000,
				2,
			);

			const stopped = worker.run();

			try {
				await queue.enqueue(job, { n: 1 });
				await bounded(first.promise);
				await client.send('XGROUP', ['DESTROY', streamQueueKey(key), STREAM_GROUP]);
				await bounded(second.promise);

				expect(most).toBe(1);
				expect(starts).toBe(2);
			} finally {
				worker.requestStop();
				await stopped;
				worker.close();
				queue.close();
			}
		});
	});

	test('failure logs classify storage and settlement failures with safe transport codes', async () => {
		await fixture(async (client, keys, services) => {
			const refused = await refusedSqlError();

			expect(refused).toMatchObject({ code: 'ERR_POSTGRES_CONNECTION_REFUSED' });

			const job = new (class extends Job {
				override readonly maxAttempts = 1;
				async handle() {
					throw new Error('PAYLOAD-MARKER handler message');
				}
			})();

			tracked(job);

			const queue = new RedisStreamsQueue(redisUrl, jobRegistry, keys);

			const key = keys[1];

			const capture = captureLogs();

			const run = async (overrides: Partial<QueueServices>) => {
				const worker = createFixtureWorker(
					redisUrl,
					{ ...services, ...overrides },
					jobRegistry,
					0,
					[key],
				);

				try {
					return await runWithLogger(capture.logger, () =>
						worker.processNext().catch((error: unknown) => error),
					);
				} finally {
					worker.close();
				}
			};

			try {
				await queue.enqueue(job, { secret: 'PAYLOAD-MARKER payload' });
				// The terminal failure cannot be stored: SQL refuses the connection.
				expect(
					await run({
						recordFailure: async () => {
							throw refused;
						},
					}),
				).toBe(true);
				await agePending(client, key);
				// The attempt cannot even open: SQL refuses before the handler runs.
				expect(
					await run({
						runAttempt: async () => {
							throw refused;
						},
					}),
				).toBe(true);

				const postgres = { errorName: 'PostgresError', codes: ['ERR_POSTGRES_CONNECTION_REFUSED'] };

				expect(
					capture.records().map(({ level, message, attempt, errorName, codes }) => ({
						level,
						message,
						attempt,
						errorName,
						codes,
					})),
				).toEqual([
					{
						level: 'warn',
						message: 'Queue failure storage unavailable',
						attempt: 1,
						...postgres,
					},
					{
						level: 'error',
						message: 'Queue job failed',
						attempt: 1,
						errorName: 'Error',
						codes: [],
					},
					{
						level: 'error',
						message: 'Queue reservation could not settle',
						attempt: 1,
						...postgres,
					},
				]);
				expect(capture.lines.join('\n')).not.toMatch(/PAYLOAD-MARKER|synthetic-db-password/);
			} finally {
				queue.close();
			}
		});
	});

	test('inline failure replays on Streams only in its original namespace with the same logical ID', async () => {
		await fixture(async (client, keys, service) => {
			const seen: string[] = [];

			const job = new (class extends Job {
				override readonly maxAttempts = 1;
				override readonly priority = 'high';
				async handle(_payload: object, context?: JobContext) {
					seen.push(required(context).jobId);

					if (seen.length === 1) {
						throw new Error('Expected inline failure');
					}
				}
			})();

			const name = tracked(job);

			process.env.APP_KEY_PREFIX = `other-${crypto.randomUUID()}`;
			const inline = createProductionQueue('sync', {
				failedJobs: service,
				registry: jobRegistry,
				runtime: {
					queueKeys: keys,
					visibilityMs: FIXTURE_VISIBILITY_MS,
				},
			});

			const foreignKeys = resolveQueueRuntimeConfig(process.env).queueKeys;

			expect(foreignKeys[0]).not.toBe(keys[0]);
			const foreign = new RedisStreamsQueue(redisUrl, jobRegistry, foreignKeys);

			const queue = new RedisStreamsQueue(redisUrl, jobRegistry, keys);

			const worker = createFixtureWorker(redisUrl, service, jobRegistry, 0, keys);

			let recordId: number | string | undefined;

			try {
				await inline.dispatch(job, {});
				const failed = required(
					(await service.listRecent(1000)).find((row) => row.job_name === name),
				);

				recordId = failed.id;
				const id = required(seen[0]);

				expect(failed.job_id).toBe(id);
				await expect(queue.replay(job, {}, crypto.randomUUID())).rejects.toThrow('namespace');
				await expect(
					service.retry(failed.id, (row) => foreign.replay(job, row.payload, row.job_id ?? '')),
				).rejects.toThrow('namespace');
				await service.retry(failed.id, (row) => queue.replay(job, row.payload, row.job_id ?? ''));
				expect(id.startsWith(`${streamQueueKey(keys[0])}/`)).toBe(true);
				expect(await entries(client, keys[0])).toHaveLength(1);
				await worker.processNext();
				expect(seen).toEqual([id, id]);
				expect((await service.listRecent(1000)).some((row) => row.id === failed.id)).toBe(false);
			} finally {
				await inline.close?.();
				worker.close();
				queue.close();
				foreign.close();

				if (recordId !== undefined) {
					await service.delete(recordId).catch(() => {});
				}
			}
		});
	});

	test('SQL failed-job replay preserves identity, resets controls, and retains recovery on rejected admission', async () => {
		await fixture(async (client, keys, failedJobs, _persistence) => {
			const service = failedJobs;

			const seen: string[] = [];

			let shouldFail = true;

			const job = new (class extends Job {
				override readonly maxAttempts = 1;
				async handle(_payload: object, context?: JobContext) {
					seen.push(required(context).jobId);
					expect(context?.deadlineAtMs).toBeUndefined();

					if (shouldFail) {
						throw new Error('Expected terminal failure');
					}
				}
			})();

			const name = tracked(job);

			const queue = new RedisStreamsQueue(redisUrl, jobRegistry, keys);

			const worker = createFixtureWorker(redisUrl, service, jobRegistry, 0, keys);

			let recordId: number | string | undefined;

			try {
				const id = await queue.enqueue(job, {}, { cancellable: true });

				await worker.processNext();
				const failed = (await service.listRecent(1000)).find((record) => record.job_name === name);

				if (!failed) {
					throw new Error('Expected recovery record');
				}

				recordId = failed.id;
				expect(failed.job_id).toBe(id);
				expect(await queue.cancel(id)).toBe(false);
				await client.set(streamQueueKey(keys[1]), 'wrong type');
				await expect(
					service.retry(failed.id, (record) =>
						queue.replay(job, record.payload, record.job_id ?? ''),
					),
				).rejects.toThrow();
				expect((await service.listRecent(1000)).some((record) => record.id === failed.id)).toBe(
					true,
				);
				await client.del(streamQueueKey(keys[1]));
				// Recreate the group after deliberate corruption repair in this isolated fixture.
				const nextWorker = createFixtureWorker(redisUrl, service, jobRegistry, 0, keys);

				try {
					// The admission completed, but the operator did not receive its acknowledgement.
					await expect(
						service.retry(failed.id, async (record) => {
							await queue.replay(job, record.payload, record.job_id ?? '');
							throw new Error('Lost replay acknowledgement');
						}),
					).rejects.toThrow('Lost replay acknowledgement');
					expect((await service.listRecent(1000)).some((record) => record.id === failed.id)).toBe(
						true,
					);
					await service.retry(failed.id, async (record) => {
						await queue.replay(job, record.payload, record.job_id ?? '');
						const envelope = JSON.parse(
							required((await entries(client, keys[1]))[0])[1][1] ?? '{}',
						);

						expect(envelope).toEqual({ name, payload: {}, attempts: 0, jobId: id });
						expect((await entries(client, keys[1])).length).toBe(2);
					});
					shouldFail = false;
					await nextWorker.processNext();
					await nextWorker.processNext();
					expect(seen).toEqual([id, id, id]);
					expect((await service.listRecent(1000)).some((record) => record.id === failed.id)).toBe(
						false,
					);
				} finally {
					nextWorker.close();
				}
				await expect(queue.replay(job, {}, 'foreign')).rejects.toThrow('namespace');
				await expect(queue.replay(job, {}, `${streamQueueKey(keys[1])}/bad`)).rejects.toThrow(
					'namespace',
				);
			} finally {
				if (recordId !== undefined) {
					await service.delete(recordId).catch(() => {});
				}

				worker.close();
				queue.close();
			}
		});
	});
	test.each(['cancelled', 'expired', 'handler'])(
		'an expired owner cannot record a terminal %s failure before its first heartbeat',
		async (scenario) => {
			await fixture(async (client, keys, services) => {
				let calls = 0;

				const job = new (class extends Job {
					override readonly maxAttempts = 1;
					async handle() {
						calls++;

						if (calls === 1) {
							await agePending(client, keys[1]);
						}

						throw new Error('terminal handler failure');
					}
				})();

				tracked(job);
				const queue = new RedisStreamsQueue(redisUrl, jobRegistry, keys);

				const stale = createFixtureWorker(
					redisUrl,
					{
						...services,
						admit: (envelope, context) => {
							// Stall after reservation, before the worker starts its heartbeat.
							Bun.sleepSync(FIXTURE_VISIBILITY_MS + 30);

							return services.admit(envelope, context);
						},
					},
					jobRegistry,
					0,
					keys,
				);

				const peer = createFixtureWorker(redisUrl, services, jobRegistry, 0, keys);

				try {
					const id = await queue.enqueue(
						job,
						{},
						scenario === 'expired' ? { timeoutMs: 1 } : { cancellable: scenario === 'cancelled' },
					);

					if (scenario === 'cancelled') {
						expect(await queue.cancel(id)).toBe(true);
					}

					expect(await stale.processNext()).toBe(true);
					expect(await services.listRecent()).toEqual([]);
					expect(await entries(client, keys[1])).toHaveLength(1);
					expect(await peer.processNext()).toBe(true);
					const failures = await services.listRecent();

					expect(failures).toHaveLength(1);
					expect(failures[0]?.job_id).toBe(id);
					expect(failures[0]?.exception).toContain(
						scenario === 'handler'
							? 'terminal handler failure'
							: scenario === 'expired'
								? 'Streams job deadline exceeded'
								: 'Streams job cancelled',
					);
					expect(calls).toBe(scenario === 'handler' ? 2 : 0);
					expect(await entries(client, keys[1])).toEqual([]);
				} finally {
					stale.close();
					peer.close();
					queue.close();
				}
			});
		},
	);

	test.each([0, 1, 2])(
		'a successful fence reply cannot record a terminal failure after expiry across %i continuation turns',
		async (turns) => {
			await fixture(async (client, keys, services) => {
				const job = new (class extends Job {
					override readonly maxAttempts = 1;
					async handle() {
						throw new Error('terminal handler failure');
					}
				})();

				tracked(job);
				const queue = new RedisStreamsQueue(redisUrl, jobRegistry, keys);

				const stale = createFixtureWorker(redisUrl, services, jobRegistry, 0, keys);

				const peer = createFixtureWorker(redisUrl, services, jobRegistry, 0, keys);

				const connection = Object.getOwnPropertyDescriptor(stale, 'client')?.value;

				if (!(connection instanceof RedisClient)) {
					throw new Error('Missing native Redis worker client');
				}

				await queue.enqueue(job, {});
				jest.useFakeTimers();
				let now = 0;

				let pauseScheduled = false;

				const clock = spyOn(performance, 'now').mockImplementation(() => {
					const at = now;

					if (turns > 0 && now === FIXTURE_VISIBILITY_MS - 1 && !pauseScheduled) {
						pauseScheduled = true;
						const pause = (remaining: number) => {
							queueMicrotask(() => {
								if (remaining === 1) {
									now = FIXTURE_VISIBILITY_MS;
								} else {
									pause(remaining - 1);
								}
							});
						};

						pause(turns);
					}

					return at;
				});

				const send = connection.send.bind(connection);

				const replies: unknown[] = [];

				const delay = spyOn(connection, 'send').mockImplementation((command, args) => {
					const response = send(command, args);

					if (command !== 'EVAL' || args[9] !== 'renew') {
						return response;
					}

					return response.then((value) => {
						replies.push(value);
						now = FIXTURE_VISIBILITY_MS - (turns > 0 ? 1 : 0);

						return value;
					});
				});

				try {
					try {
						expect(await stale.processNext()).toBe(true);
					} finally {
						delay.mockRestore();
						clock.mockRestore();
						jest.useRealTimers();
					}

					expect(replies).toEqual([1]);
					expect(await services.listRecent()).toEqual([]);
					expect(await entries(client, keys[1])).toHaveLength(1);
					await agePending(client, keys[1]);
					expect(await peer.processNext()).toBe(true);
					expect(await services.listRecent()).toMatchObject([
						{ exception: expect.stringContaining('terminal handler failure') },
					]);
					expect(await entries(client, keys[1])).toEqual([]);
				} finally {
					stale.close();
					peer.close();
					queue.close();
				}
			});
		},
	);

	test('reclaim during failure persistence keeps one SQL row while replay and equal payloads fail independently', async () => {
		await fixture(async (client, keys, services) => {
			let calls = 0;

			const job = new (class extends Job {
				override readonly maxAttempts = 1;
				async handle() {
					throw new Error(`handler failure ${++calls}`);
				}
			})();

			tracked(job);
			const queue = new RedisStreamsQueue(redisUrl, jobRegistry, keys);

			const peer = createFixtureWorker(redisUrl, services, jobRegistry, 0, keys);

			let originalRow: string | number | undefined;

			const stale = createFixtureWorker(
				redisUrl,
				{
					...services,
					recordFailure: async (input) => {
						// The first SQL write is delayed past a successful Redis fence.
						await agePending(client, keys[1]);
						await peer.processNext();
						const row = await services.recordFailure(input);

						originalRow = row.id;

						return row;
					},
				},
				jobRegistry,
				0,
				keys,
			);

			try {
				const id = await queue.enqueue(job, { task: 1 });

				expect(await stale.processNext()).toBe(true);
				const rows = await services.listRecent();

				expect(rows).toHaveLength(1);
				expect(rows[0]?.id).toBe(originalRow);
				expect(rows[0]?.exception).toContain('handler failure 2');
				expect(rows[0]?.payload).toEqual({ task: 1 });
				expect(await entries(client, keys[1])).toEqual([]);
				await queue.replay(job, { task: 1 }, id);
				const other = await queue.enqueue(job, { task: 1 });

				expect(await peer.processNext()).toBe(true);
				expect(await peer.processNext()).toBe(true);
				const all = await services.listRecent();

				expect(all.map((row) => row.job_id).sort()).toEqual([id, id, other].sort());
				expect(new Set(all.map((row) => row.delivery_key)).size).toBe(3);
			} finally {
				stale.close();
				peer.close();
				queue.close();
			}
		});
	});

	test('cancelled and deadline failures retain logical identity in SQL', async () => {
		await fixture(async (_client, keys, failedJobs, _persistence) => {
			const service = failedJobs;

			const job = new (class extends Job {
				async handle() {
					throw new Error('Must not execute');
				}
			})();

			const name = tracked(job);

			const queue = new RedisStreamsQueue(redisUrl, jobRegistry, keys);

			const worker = createFixtureWorker(redisUrl, service, jobRegistry, 0, keys);

			const ids: Array<number | string> = [];

			try {
				const cancelled = await queue.enqueue(job, {}, { cancellable: true });

				await queue.cancel(cancelled);
				await worker.processNext();
				const expired = await queue.enqueue(job, {}, { timeoutMs: 10 });

				await Bun.sleep(30);
				await worker.processNext();
				const failures = (await service.listRecent(1000)).filter(
					(record) => record.job_name === name,
				);

				ids.push(...failures.map((record) => record.id));
				expect(failures.map((record) => record.job_id).sort()).toEqual([cancelled, expired].sort());
				expect(failures.map((record) => record.exception).sort()).toEqual(
					['Streams job cancelled', 'Streams job deadline exceeded'].sort(),
				);
			} finally {
				for (const id of ids) {
					await service.delete(id);
				}

				worker.close();
				queue.close();
			}
		});
	});
	test('cancellation survives queue close and SQL failure until a recovered worker acknowledges', async () => {
		await fixture(async (client, keys, _failedJobs, persistence) => {
			let calls = 0;

			let failures = 0;

			const job = new (class extends Job {
				async handle() {
					calls++;
				}
			})();

			tracked(job);
			const queue = new RedisStreamsQueue(redisUrl, jobRegistry, keys);

			const failed = {
				recordFailure: async (failure: { exception: string }) => {
					expect(failure.exception).toBe('Streams job cancelled');

					if (++failures === 1) {
						throw new Error('SQL unavailable');
					}
				},
			};

			const first = createFixtureWorker(
				redisUrl,
				overrideQueueRecorder(persistence, failed as never),
				jobRegistry,
				0,
				keys,
			);

			try {
				const id = await queue.enqueue(job, {}, { cancellable: true });

				expect(await queue.cancel(id)).toBe(true);
				expect(await queue.cancel(id)).toBe(true);
				queue.close();
				await expect(first.processNext()).rejects.toThrow('SQL unavailable');
				first.close();
				expect(await client.send('HGET', [streamControlKey(keys[1], id), 'state'])).toBe(
					'cancelled',
				);
				await agePending(client, keys[1]);
				const next = createFixtureWorker(
					redisUrl,
					overrideQueueRecorder(persistence, failed as never),
					jobRegistry,
					0,
					keys,
				);

				try {
					expect(await next.processNext()).toBe(true);
				} finally {
					next.close();
				}
				expect(calls).toBe(0);
				expect(failures).toBe(2);
				expect(await client.send('EXISTS', [streamControlKey(keys[1], id)])).toBe(0);
				const fresh = new RedisStreamsQueue(redisUrl, jobRegistry, keys);

				try {
					expect(await fresh.cancel(id)).toBe(false);
				} finally {
					fresh.close();
				}
			} finally {
				first.close();
				queue.close();
			}
		});
	});
	test('cancelled retries wake promptly without resetting the job identity or calling its handler again', async () => {
		await fixture(async (client, keys, _failedJobs, persistence) => {
			let calls = 0;

			let failures = 0;

			const job = new (class extends Job {
				override readonly backoffMs = 3600000;
				async handle() {
					calls++;
					throw new Error('Retry later');
				}
			})();

			tracked(job);
			const queue = new RedisStreamsQueue(redisUrl, jobRegistry, keys);

			const worker = createFixtureWorker(
				redisUrl,
				overrideQueueRecorder(persistence, {
					recordFailure: async () => {
						failures++;
					},
				} as never),
				jobRegistry,
				0,
				keys,
			);

			try {
				const id = await queue.enqueue(job, {}, { cancellable: true });

				expect(await worker.processNext()).toBe(true);
				const members = (await client.send('ZRANGE', [
					streamRetryKey(keys[1]),
					'0',
					'-1',
				])) as string[];

				expect(JSON.parse(required(members[0])).jobId).toBe(id);
				expect(await queue.cancel(id)).toBe(true);
				expect(
					Number(await client.send('ZSCORE', [streamRetryKey(keys[1]), required(members[0])])),
				).toBe(0);
				expect(await worker.processNext()).toBe(true);
				expect(calls).toBe(1);
				expect(failures).toBe(1);
				expect(
					await client.send('EXISTS', [streamControlKey(keys[1], id), streamRetryKey(keys[1])]),
				).toBe(0);
			} finally {
				worker.close();
				queue.close();
			}
		});
	});
	test('running cancellation aborts cooperative I/O and retains ownership while ignored', async () => {
		await fixture(async (client, keys, failedJobs, persistence) => {
			for (const cooperative of [true, false]) {
				let started: () => void = () => {};

				const entered = new Promise<void>((resolve) => {
					started = resolve;
				});

				let returned = false;

				let failures = 0;

				const ignoredCancellation = Promise.withResolvers<void>();

				const releaseIgnoredJob = Promise.withResolvers<void>();

				const job = new (class extends Job {
					async handle(_payload: object, context?: JobContext) {
						const signal = required(context).signal;

						started();

						if (cooperative) {
							await new Promise<void>((_resolve, reject) =>
								signal.addEventListener('abort', () => reject(signal.reason), { once: true }),
							);
						} else {
							signal.addEventListener('abort', () => ignoredCancellation.resolve(), { once: true });
							await releaseIgnoredJob.promise;
							expect(signal.aborted).toBe(true);
						}

						returned = true;
					}
				})();

				tracked(job);
				const queue = new RedisStreamsQueue(redisUrl, jobRegistry, keys);

				const heartbeats = manualHeartbeats();

				const worker = createFixtureWorker(
					redisUrl,
					overrideQueueRecorder(persistence, {
						recordFailure: async (failure: { exception: string }) => {
							expect(failure.exception).toBe('Streams job cancelled');
							failures++;
						},
					} as never),
					jobRegistry,
					0,
					keys,
				);

				const renewals = observeRenewals(worker);

				const competitor = createFixtureWorker(redisUrl, failedJobs as never, jobRegistry, 0, keys);

				try {
					const id = await queue.enqueue(job, {}, { cancellable: true });

					const running = worker.processNext();

					await entered;
					expect(await queue.cancel(id)).toBe(true);
					// The next heartbeat's renewal reads the cancellation and aborts the handler.
					await renewals.quiet();
					heartbeats.tick();

					if (!cooperative) {
						await bounded(
							ignoredCancellation.promise,
							'worker observes cancellation during renewal',
						);
						expect(returned).toBe(false);

						// The handler ignores the cancellation: every later heartbeat still renews.
						for (let heartbeat = 0; heartbeat < 2; heartbeat++) {
							await renewAgedLease(client, keys[1], heartbeats, renewals);
							expect(await competitor.processNext()).toBe(false);
						}

						expect(await client.send('EXISTS', [streamControlKey(keys[1], id)])).toBe(1);
						releaseIgnoredJob.resolve();
					}

					expect(await running).toBe(true);
					expect(failures).toBe(1);
					expect(await client.send('EXISTS', [streamControlKey(keys[1], id)])).toBe(0);
				} finally {
					releaseIgnoredJob.resolve();
					heartbeats.restore();
					renewals.restore();
					worker.close();
					competitor.close();
					queue.close();
				}
			}
		});
	});
	test('cancellation fences retry scheduling and stale owners cannot erase the control record', async () => {
		await fixture(async (client, keys, failedJobs, _persistence) => {
			const queue = new RedisStreamsQueue(redisUrl, jobRegistry, keys);

			const job = new (class extends Job {
				async handle() {}
			})();

			const name = tracked(job);

			const worker = createFixtureWorker(redisUrl, failedJobs as never, jobRegistry, 0, keys);

			try {
				await worker.processNext();
				const id = await queue.enqueue(job, {}, { cancellable: true });

				const original = required(
					(await reserveStreamJob(client, keys[1], 'original', '0-0', FIXTURE_VISIBILITY_MS))
						.reservation ?? undefined,
				);

				expect(await queue.cancel(id)).toBe(true);
				await expect(
					scheduleStreamRetry(
						client,
						keys[1],
						original,
						{ name, payload: {}, jobId: id, attempts: 0, cancellable: true },
						0,
						FIXTURE_VISIBILITY_MS,
					),
				).rejects.toThrow('cancelled');
				expect(await client.send('ZCARD', [streamRetryKey(keys[1])])).toBe(0);
				await agePending(client, keys[1]);
				await reserveStreamJob(client, keys[1], 'replacement', '0-0', FIXTURE_VISIBILITY_MS);
				expect(
					await updateStreamReservation(
						client,
						keys[1],
						original,
						'ack',
						streamControlKey(keys[1], id),
						FIXTURE_VISIBILITY_MS,
					),
				).toBe(false);
				expect(await client.send('HGET', [streamControlKey(keys[1], id), 'state'])).toBe(
					'cancelled',
				);
			} finally {
				worker.close();
				queue.close();
			}
		});
	});
	test('control corruption fails closed and cannot acknowledge business work', async () => {
		await fixture(async (client, keys, failedJobs, _persistence) => {
			let calls = 0;

			const job = new (class extends Job {
				async handle() {
					calls++;
				}
			})();

			const name = tracked(job);

			const queue = new RedisStreamsQueue(redisUrl, jobRegistry, keys);

			const worker = createFixtureWorker(redisUrl, failedJobs as never, jobRegistry, 0, keys);

			try {
				await worker.processNext();
				const id = await queue.enqueue(job, {}, { cancellable: true });

				await client.set(streamRetryKey(keys[1]), 'wrong type');
				await expect(queue.cancel(id)).rejects.toThrow('retry key type');
				expect(await client.send('HGET', [streamControlKey(keys[1], id), 'state'])).toBe('active');
				await client.del(streamRetryKey(keys[1]));
				const reservation = required(
					(await reserveStreamJob(client, keys[1], 'owner', '0-0', FIXTURE_VISIBILITY_MS))
						.reservation ?? undefined,
				);

				await client.del(streamControlKey(keys[1], id));
				await expect(
					scheduleStreamRetry(
						client,
						keys[1],
						reservation,
						{ name, payload: {}, jobId: id, attempts: 0, cancellable: true },
						0,
						FIXTURE_VISIBILITY_MS,
					),
				).rejects.toThrow('control state');
				await agePending(client, keys[1]);
				await expect(worker.processNext()).rejects.toThrow('control state');
				await client.set(streamControlKey(keys[1], id), 'wrong type');
				await expect(
					updateStreamReservation(
						client,
						keys[1],
						{ ...reservation, owner: 'wrong' },
						'ack',
						streamControlKey(keys[1], id),
						FIXTURE_VISIBILITY_MS,
					),
				).resolves.toBe(false);
				expect(calls).toBe(0);
				expect((await entries(client, keys[1])).length).toBe(1);
			} finally {
				worker.close();
				queue.close();
			}
		});
	});
	test('a lost cancellation reply remains durable and retrying cannot re-admit a promoted job', async () => {
		await fixture(async (client, keys, failedJobs, _persistence) => {
			let calls = 0;

			const job = new (class extends Job {
				override readonly backoffMs = 3600000;
				async handle() {
					calls++;
					throw new Error('retry');
				}
			})();

			tracked(job);
			const queue = new RedisStreamsQueue(redisUrl, jobRegistry, keys);

			const worker = createFixtureWorker(redisUrl, failedJobs as never, jobRegistry, 0, keys);

			try {
				const id = await queue.enqueue(job, {}, { cancellable: true });

				await worker.processNext();
				const lostReply = {
					send: async (command: string, args: string[]) => {
						await client.send(command, args);
						throw new Error('Lost cancellation reply');
					},
				};

				await expect(cancelStreamJob(lostReply as never, keys[1], id)).rejects.toThrow(
					'Lost cancellation reply',
				);
				expect(await promoteStreamRetries(client, keys[1])).toBe(1);
				expect(await queue.cancel(id)).toBe(true);
				expect(await promoteStreamRetries(client, keys[1])).toBe(0);
				expect((await entries(client, keys[1])).length).toBe(1);
				await worker.processNext();
				expect(calls).toBe(1);
			} finally {
				worker.close();
				queue.close();
			}
		});
	});
	test('cancellation during a failing handler blocks its deferred retry', async () => {
		await fixture(async (client, keys, _failedJobs, persistence) => {
			const queue = new RedisStreamsQueue(redisUrl, jobRegistry, keys);

			let failures = 0;

			const job = new (class extends Job {
				async handle(_payload: object, context?: JobContext) {
					expect(await queue.cancel(required(context).jobId)).toBe(true);
					throw new Error('Failed after requesting cancellation');
				}
			})();

			const name = tracked(job);

			const worker = createFixtureWorker(
				redisUrl,
				overrideQueueRecorder(persistence, {
					recordFailure: async (failure: { exception: string }) => {
						expect(failure.exception).toBe('Streams job cancelled');
						failures++;
					},
				} as never),
				jobRegistry,
				0,
				keys,
			);

			try {
				const id = await queue.enqueue(job, {}, { cancellable: true });

				await worker.processNext();
				expect(failures).toBe(1);
				expect(
					await client.send('EXISTS', [streamControlKey(keys[1], id), streamRetryKey(keys[1])]),
				).toBe(0);
				await client.send('XADD', [
					streamQueueKey(keys[1]),
					'*',
					'payload',
					JSON.stringify({ name, payload: {}, jobId: 'foreign', attempts: 0, cancellable: true }),
				]);
				expect(await worker.processNext()).toBe(true);
				expect(await client.send('XLEN', [streamDeadLetterKey(keys[1])])).toBe(1);
			} finally {
				worker.close();
				queue.close();
			}
		});
	});
	test('only opted-in identities in this queue namespace can be cancelled', async () => {
		await fixture(async (_client, keys, _failedJobs, _persistence) => {
			const job = new (class extends Job {
				async handle() {}
			})();

			tracked(job);
			const queue = new RedisStreamsQueue(redisUrl, jobRegistry, keys);

			try {
				const id = await queue.enqueue(job, {});

				expect(await queue.cancel(id)).toBe(false);
				for (const value of [
					'bad',
					`${streamQueueKey(keys[1])}/bad`,
					`other:stream/${crypto.randomUUID()}`,
				]) {
					await expect(queue.cancel(value)).rejects.toThrow('job ID');
				}

				await expect(queue.enqueue(job, {}, { cancellable: 'true' as never })).rejects.toThrow(
					'boolean',
				);
			} finally {
				queue.close();
			}
		});
	});
	test('a job completed before its Redis deadline is acknowledged once and cannot be cancelled', async () => {
		await fixture(async (client, keys, failedJobs) => {
			const handled: string[] = [];

			const job = new (class extends Job {
				async handle(_payload: object, context?: JobContext) {
					const { jobId, signal, deadlineAtMs } = required(context);

					signal.throwIfAborted();
					expect(required(deadlineAtMs)).toBeGreaterThan(await readStreamTime(client));
					handled.push(jobId);
				}
			})();

			tracked(job);
			const queue = new RedisStreamsQueue(redisUrl, jobRegistry, keys);

			const worker = createFixtureWorker(redisUrl, failedJobs, jobRegistry, 0, keys);

			try {
				const id = await queue.enqueue(job, {}, { cancellable: true, timeoutMs: 60_000 });

				expect(await worker.processNext()).toBe(true);
				expect(handled).toEqual([id]);
				expect(await queue.cancel(id)).toBe(false);
				expect(await entries(client, keys[1])).toEqual([]);
				expect(await client.send('ZCARD', [streamRetryKey(keys[1])])).toBe(0);
				expect(await failedJobs.listRecent(1)).toEqual([]);
				expect(await worker.processNext()).toBe(false);
			} finally {
				worker.close();
				queue.close();
			}
		});
	});
	test('expired queued jobs never invoke handlers and retain recovery state if SQL recording fails', async () => {
		await fixture(async (client, keys, _failedJobs, persistence) => {
			let calls = 0;

			let records = 0;

			const job = new (class extends Job {
				async handle() {
					calls++;
				}
			})();

			tracked(job);
			const queue = new RedisStreamsQueue(redisUrl, jobRegistry, keys);

			const worker = createFixtureWorker(
				redisUrl,
				overrideQueueRecorder(persistence, {
					recordFailure: async (failure: { exception: string }) => {
						expect(failure.exception).toBe('Streams job deadline exceeded');

						if (++records === 1) {
							throw new Error('SQL unavailable');
						}
					},
				} as never),
				jobRegistry,
				0,
				keys,
			);

			try {
				const id = await queue.enqueue(job, {}, { timeoutMs: 20 });

				const envelope = JSON.parse(required((await entries(client, keys[1]))[0])[1][1] ?? '{}');

				expect(envelope.jobId).toBe(id);
				expect(envelope.deadlineAtMs).toBeGreaterThan(0);
				await Bun.sleep(40);
				await expect(worker.processNext()).rejects.toThrow('SQL unavailable');
				expect((await entries(client, keys[1])).length).toBe(1);
				await agePending(client, keys[1]);
				expect(await worker.processNext()).toBe(true);
				expect(calls).toBe(0);
				expect(records).toBe(2);
				expect(await entries(client, keys[1])).toEqual([]);
			} finally {
				worker.close();
				queue.close();
			}
		});
	});
	test('live deadlines abort cooperative handlers without retrying them', async () => {
		await fixture(async (client, keys, _failedJobs, persistence) => {
			let aborted = false;

			let failures = 0;

			const job = new (class extends Job {
				override readonly maxAttempts = 10;
				async handle(_payload: object, context?: JobContext) {
					const signal = required(context).signal;

					await new Promise<void>((_resolve, reject) => {
						signal.addEventListener(
							'abort',
							() => {
								aborted = true;
								reject(signal.reason);
							},
							{ once: true },
						);
					});
				}
			})();

			tracked(job);
			const queue = new RedisStreamsQueue(redisUrl, jobRegistry, keys);

			const worker = createFixtureWorker(
				redisUrl,
				overrideQueueRecorder(persistence, {
					recordFailure: async () => {
						failures++;
					},
				} as never),
				jobRegistry,
				0,
				keys,
			);

			try {
				await worker.processNext();
				await queue.enqueue(job, {}, { timeoutMs: 200 });
				expect(await worker.processNext()).toBe(true);
				expect(aborted).toBe(true);
				expect(failures).toBe(1);
				expect(await entries(client, keys[1])).toEqual([]);
				expect(await client.send('ZCARD', [streamRetryKey(keys[1])])).toBe(0);
			} finally {
				worker.close();
				queue.close();
			}
		});
	});
	test('deadline persists across retry admission and restart and caps the retry due time', async () => {
		await fixture(async (client, keys, _failedJobs, persistence) => {
			let calls = 0;

			let failures = 0;

			const job = new (class extends Job {
				override readonly backoffMs = 10000;
				async handle() {
					calls++;
					throw new Error('Retry');
				}
			})();

			tracked(job);
			const queue = new RedisStreamsQueue(redisUrl, jobRegistry, keys);

			const failed = {
				recordFailure: async () => {
					failures++;
				},
			};

			const first = createFixtureWorker(
				redisUrl,
				overrideQueueRecorder(persistence, failed as never),
				jobRegistry,
				0,
				keys,
			);

			try {
				await first.processNext();
				await queue.enqueue(job, {}, { timeoutMs: 300 });
				const original = JSON.parse(required((await entries(client, keys[1]))[0])[1][1] ?? '{}');

				expect(await first.processNext()).toBe(true);
				first.close();
				const scheduled = (await client.send('ZRANGE', [
					streamRetryKey(keys[1]),
					'0',
					'-1',
				])) as string[];

				expect(JSON.parse(required(scheduled[0])).deadlineAtMs).toBe(original.deadlineAtMs);
				expect(
					Number(await client.send('ZSCORE', [streamRetryKey(keys[1]), required(scheduled[0])])),
				).toBe(original.deadlineAtMs);
				await Bun.sleep(320);
				const second = createFixtureWorker(
					redisUrl,
					overrideQueueRecorder(persistence, failed as never),
					jobRegistry,
					0,
					keys,
				);

				try {
					expect(await second.processNext()).toBe(true);
				} finally {
					second.close();
				}
				expect(calls).toBe(1);
				expect(failures).toBe(1);
				expect(await entries(client, keys[1])).toEqual([]);
			} finally {
				first.close();
				queue.close();
			}
		});
	});
	test('deadline does not release ownership while a handler ignores its aborted signal', async () => {
		await fixture(async (client, keys, _failedJobs, persistence) => {
			let returned = false;

			let failures = 0;

			const job = new (class extends Job {
				async handle(_payload: object, context?: JobContext) {
					await Bun.sleep(250);
					expect(required(context).signal.aborted).toBe(true);
					returned = true;
				}
			})();

			tracked(job);
			const queue = new RedisStreamsQueue(redisUrl, jobRegistry, keys);

			const worker = createFixtureWorker(
				redisUrl,
				overrideQueueRecorder(persistence, {
					recordFailure: async () => {
						expect(returned).toBe(true);
						failures++;
					},
				} as never),
				jobRegistry,
				0,
				keys,
			);

			try {
				await worker.processNext();
				await queue.enqueue(job, {}, { timeoutMs: 100 });
				const running = worker.processNext();

				await Bun.sleep(150);
				expect(returned).toBe(false);
				expect((await entries(client, keys[1])).length).toBe(1);
				expect(await running).toBe(true);
				expect(failures).toBe(1);
				expect(await entries(client, keys[1])).toEqual([]);
			} finally {
				worker.close();
				queue.close();
			}
		});
	});
	test('invalid admission timeouts cannot enqueue work', async () => {
		await fixture(async (client, keys, _failedJobs, _persistence) => {
			const job = new (class extends Job {
				async handle() {}
			})();

			tracked(job);
			const queue = new RedisStreamsQueue(redisUrl, jobRegistry, keys);

			try {
				for (const timeoutMs of [0, -1, 0.1, NaN, Infinity, 2147483648]) {
					await expect(queue.enqueue(job, {}, { timeoutMs })).rejects.toThrow('timeoutMs');
				}

				expect(await entries(client, keys[1])).toEqual([]);
			} finally {
				queue.close();
			}
		});
	});
	test('persisted backoff frees workers and resumes attempts and identity after restart', async () => {
		await fixture(async (client, keys, _failedJobs, persistence) => {
			const identities: string[] = [];

			let failures = 0;

			class Retry extends Job {
				override readonly maxAttempts = 3;
				override readonly backoffMs = 100;
				async handle(_payload: object, context?: JobContext) {
					identities.push(required(context).jobId);
					throw new Error('Expected retry');
				}
			}

			const job = new Retry();

			tracked(job);
			const queue = new RedisStreamsQueue(redisUrl, jobRegistry, keys);

			const failed = {
				recordFailure: async () => {
					failures++;
				},
			};

			try {
				await queue.dispatch(job, {});
				for (let attempt = 0; attempt < 3; attempt++) {
					const worker = createFixtureWorker(
						redisUrl,
						overrideQueueRecorder(persistence, failed as never),
						jobRegistry,
						0,
						keys,
					);

					try {
						expect(await worker.processNext()).toBe(true);
						expect(identities.length).toBe(attempt + 1);
						expect(await queueDepth(redisUrl, keys)).toBe(attempt < 2 ? 1 : 0);
						expect(await worker.processNext()).toBe(false);
						expect(await entries(client, keys[1])).toEqual([]);

						if (attempt < 2) {
							const scheduled = (await client.send('ZRANGE', [
								streamRetryKey(keys[1]),
								'0',
								'-1',
							])) as string[];

							expect(JSON.parse(required(scheduled[0])).attempts).toBe(attempt + 1);
						}
					} finally {
						worker.close();
					}

					if (attempt < 2) {
						await Bun.sleep(120 * (attempt + 1));
					}
				}

				expect(failures).toBe(1);
				expect(new Set(identities).size).toBe(1);
				expect(await client.send('EXISTS', [streamRetryKey(keys[1])])).toBe(0);
			} finally {
				queue.close();
			}
		});
	});
	test('retry scheduling fences expired owners and validates destinations before acknowledgement', async () => {
		await fixture(async (client, keys, failedJobs, _persistence) => {
			const key = keys[1];

			const job = new (class extends Job {
				async handle() {}
			})();

			const name = tracked(job);

			const queue = new RedisStreamsQueue(redisUrl, jobRegistry, keys);

			const worker = createFixtureWorker(redisUrl, failedJobs as never, jobRegistry, 0, keys);

			try {
				await worker.processNext();
				await queue.dispatch(job, {});
				const reservation = required(
					(await reserveStreamJob(client, key, 'owner', '0-0', FIXTURE_VISIBILITY_MS))
						.reservation ?? undefined,
				);

				const next = { name, payload: {}, attempts: 1, jobId: 'stable' };

				await client.set(streamRetryKey(key), 'wrong type');
				await expect(
					scheduleStreamRetry(client, key, reservation, next, 0, FIXTURE_VISIBILITY_MS),
				).rejects.toThrow('retry key type');
				expect((await entries(client, key)).length).toBe(1);
				await client.del(streamRetryKey(key));
				await agePending(client, key);
				await expect(
					scheduleStreamRetry(client, key, reservation, next, 0, FIXTURE_VISIBILITY_MS),
				).rejects.toThrow('lease lost');
				const recovered = required(
					(await reserveStreamJob(client, key, 'replacement', '0-0', FIXTURE_VISIBILITY_MS))
						.reservation ?? undefined,
				);

				await expect(
					scheduleStreamRetry(client, key, reservation, next, 0, FIXTURE_VISIBILITY_MS),
				).rejects.toThrow('lease lost');
				await scheduleStreamRetry(client, key, recovered, next, 0, FIXTURE_VISIBILITY_MS);
				expect(await entries(client, key)).toEqual([]);
				expect(await promoteStreamRetries(client, key)).toBe(1);
				expect(JSON.parse(required((await entries(client, key))[0])[1][1] ?? '{}')).toEqual(next);
			} finally {
				worker.close();
				queue.close();
			}
		});
	});
	test('lost schedule and promotion replies retain exactly one admitted retry', async () => {
		await fixture(async (client, keys, failedJobs, _persistence) => {
			const key = keys[1];

			const job = new (class extends Job {
				async handle() {}
			})();

			const name = tracked(job);

			const queue = new RedisStreamsQueue(redisUrl, jobRegistry, keys);

			const worker = createFixtureWorker(redisUrl, failedJobs as never, jobRegistry, 0, keys);

			const loseReply = {
				send: async (command: string, args: string[]) => {
					await client.send(command, args);
					throw new Error('Lost reply after server execution');
				},
			};

			try {
				await worker.processNext();
				await queue.dispatch(job, {});
				const reservation = required(
					(await reserveStreamJob(client, key, 'owner', '0-0', FIXTURE_VISIBILITY_MS))
						.reservation ?? undefined,
				);

				const next = { name, payload: {}, attempts: 1, jobId: 'stable' };

				await expect(
					scheduleStreamRetry(loseReply as never, key, reservation, next, 0, FIXTURE_VISIBILITY_MS),
				).rejects.toThrow('Lost reply');
				expect(await entries(client, key)).toEqual([]);
				await expect(
					scheduleStreamRetry(client, key, reservation, next, 0, FIXTURE_VISIBILITY_MS),
				).rejects.toThrow('lease lost');
				const poll = (through: unknown) =>
					pollStreamPriorities(through as never, [key], 'next', ['0-0'], FIXTURE_VISIBILITY_MS);

				await expect(poll(loseReply)).rejects.toThrow('Lost reply');
				expect((await poll(client)).hit).toBeNull();
				expect((await entries(client, key)).length).toBe(1);
			} finally {
				worker.close();
				queue.close();
			}
		});
	});
	test('concurrent bounded promotion preserves every distinct envelope and priority', async () => {
		await fixture(async (client, keys, _failedJobs, _persistence) => {
			const key = keys[0];

			for (let i = 0; i < 205; i++) {
				await client.send('ZADD', [streamRetryKey(key), '0', JSON.stringify({ jobId: String(i) })]);
			}

			await ensureStreamGroup(client, key);

			const poll = (through: RedisClient, at: string) =>
				pollStreamPriorities(through, [at], 'owner', ['0-0'], FIXTURE_VISIBILITY_MS);

			await poll(client, key);
			expect(await client.send('ZCARD', [streamRetryKey(key)])).toBe(105);
			const other = new RedisClient(redisUrl);

			try {
				await Promise.all([poll(client, key), poll(other, key)]);
				expect((await entries(client, key)).length).toBe(205);
				expect(await entries(client, keys[1])).toEqual([]);
				expect(await client.send('EXISTS', [streamRetryKey(key)])).toBe(0);
			} finally {
				other.close();
			}
			await client.send('ZADD', [streamRetryKey(keys[2]), '0', 'payload']);
			await client.set(streamQueueKey(keys[2]), 'wrong type');
			await expect(poll(client, keys[2])).rejects.toThrow('promotion key type');
			expect(await client.send('ZCARD', [streamRetryKey(keys[2])])).toBe(1);
		});
	});
	test('dispatch and consumer groups preserve priority and delete only acknowledged entries', async () => {
		await fixture(async (client, keys, failedJobs, _persistence) => {
			const seen: string[] = [];

			class Echo extends Job<{ marker: string }> {
				constructor(override readonly priority: 'high' | 'default' | 'low') {
					super();
				}
				async handle(payload: { marker: string }, context?: JobContext) {
					expect(context?.jobId).toContain(':stream/');
					expect(context?.signal.aborted).toBe(false);
					seen.push(payload.marker);
				}
			}

			const queue = new RedisStreamsQueue(redisUrl, jobRegistry, keys);

			const worker = createFixtureWorker(redisUrl, failedJobs as never, jobRegistry, 0, keys);

			try {
				for (const priority of ['low', 'default', 'high'] as const) {
					const job = new Echo(priority);

					tracked(job);
					await queue.dispatch(job, { marker: priority });
				}

				expect(await queueDepth(redisUrl, keys)).toBe(3);
				for (let i = 0; i < 3; i++) {
					expect(await worker.processNext()).toBe(true);
				}

				expect(seen).toEqual(['high', 'default', 'low']);
				expect(await queueDepth(redisUrl, keys)).toBe(0);
				for (const key of keys) {
					expect(await entries(client, key)).toEqual([]);
					expect(
						await client.send('XINFO', ['CONSUMERS', streamQueueKey(key), STREAM_GROUP]),
					).toEqual([]);
				}

				expect(await worker.processNext()).toBe(false);
			} finally {
				worker.close();
				queue.close();
			}
		});
	});

	test('Redis factories create Streams producers and workers', async () => {
		await fixture(async (_client, _keys, failedJobs, _persistence) => {
			const queue = createProductionQueue('redis', {
				redisUrl,
				failedJobs: failedJobs as never,
				registry: jobRegistry,
			});

			const worker = createQueueWorker(redisUrl, failedJobs as never, jobRegistry);

			try {
				expect(queue).toBeInstanceOf(RedisStreamsQueue);
				expect(worker).toBeInstanceOf(RedisStreamsWorker);
			} finally {
				queue.close?.();
				worker.close();
			}
		});
	});

	test('a storage quarantine needs the minimum delivery count Redis holds for the entry', async () => {
		await fixture(async (client, keys) => {
			const key = keys[1];

			const action = (minDeliveries: number) => ({
				quarantine: 'QUEUE_FAILURE_STORAGE_UNAVAILABLE' as const,
				minDeliveries,
			});

			const deliveries = async () => {
				const [entry] = (await client.send('XPENDING', [
					streamQueueKey(key),
					STREAM_GROUP,
					'-',
					'+',
					'1',
				])) as Array<[string, string, number, number]>;

				return entry?.[3];
			};

			await ensureStreamGroup(client, key);
			const id = String(await client.send('XADD', [streamQueueKey(key), '*', 'payload', 'raw']));

			const reserve = async () => {
				const { reservation } = await reserveStreamJob(
					client,
					key,
					'owner',
					'0-0',
					FIXTURE_VISIBILITY_MS,
				);

				expect(reservation?.id).toBe(id);

				return required(reservation ?? undefined);
			};

			const first = await reserve();

			expect(await deliveries()).toBe(1);
			// Redis checks its own delivery count, so a premature quarantine is refused atomically.
			expect(
				await updateStreamReservation(
					client,
					key,
					first,
					action(2),
					undefined,
					FIXTURE_VISIBILITY_MS,
				),
			).toBe(false);
			expect(await deliveries()).toBe(1);
			expect(await client.send('XLEN', [streamDeadLetterKey(key)])).toBe(0);
			expect((await entries(client, key)).map(([entry]) => entry)).toEqual([id]);

			await agePending(client, key);
			const second = await reserve();

			expect(await deliveries()).toBe(2);
			expect(
				await updateStreamReservation(
					client,
					key,
					second,
					action(3),
					undefined,
					FIXTURE_VISIBILITY_MS,
				),
			).toBe(false);
			expect(await client.send('XLEN', [streamDeadLetterKey(key)])).toBe(0);
			expect(
				await updateStreamReservation(
					client,
					key,
					second,
					action(2),
					undefined,
					FIXTURE_VISIBILITY_MS,
				),
			).toBe(true);
			expect(await entries(client, key)).toEqual([]);
			expect(await client.send('XLEN', [streamDeadLetterKey(key)])).toBe(1);
		});
	});

	test("expired and stale owners cannot renew or acknowledge another consumer's work", async () => {
		await fixture(async (client, keys, failedJobs, _persistence) => {
			const key = keys[1];

			const worker = createFixtureWorker(redisUrl, failedJobs as never, jobRegistry, 0, [key]);

			try {
				await worker.processNext();
				const id = String(await client.send('XADD', [streamQueueKey(key), '*', 'payload', 'raw']));

				await client.send('XREADGROUP', [
					'GROUP',
					STREAM_GROUP,
					'old',
					'COUNT',
					'1',
					'STREAMS',
					streamQueueKey(key),
					'>',
				]);
				const old = { id, owner: 'old', payload: 'raw' };

				expect(
					await updateStreamReservation(
						client,
						key,
						old,
						'renew',
						undefined,
						FIXTURE_VISIBILITY_MS,
					),
				).toBe(true);
				await agePending(client, key);
				expect(
					await updateStreamReservation(
						client,
						key,
						old,
						'renew',
						undefined,
						FIXTURE_VISIBILITY_MS,
					),
				).toBe(false);
				expect(
					await updateStreamReservation(client, key, old, 'ack', undefined, FIXTURE_VISIBILITY_MS),
				).toBe(false);
				await client.send('XAUTOCLAIM', [
					streamQueueKey(key),
					STREAM_GROUP,
					'replacement',
					'200',
					'0-0',
					'COUNT',
					'1',
				]);
				expect(
					await updateStreamReservation(client, key, old, 'ack', undefined, FIXTURE_VISIBILITY_MS),
				).toBe(false);
				expect(
					await updateStreamReservation(
						client,
						key,
						{ ...old, owner: 'replacement' },
						'ack',
						undefined,
						FIXTURE_VISIBILITY_MS,
					),
				).toBe(true);
				expect(await entries(client, key)).toEqual([]);
			} finally {
				worker.close();
			}
		});
	});

	test('failed SQL recording retains the pending entry and recovery preserves transport identity', async () => {
		await fixture(async (client, keys, _failedJobs, persistence) => {
			const key = keys[1];

			const identities: string[] = [];

			class Failure extends Job {
				override readonly maxAttempts = 1;
				async handle(_payload: object, context?: JobContext) {
					identities.push(required(context).jobId);
					throw new Error('business failure');
				}
			}

			const job = new Failure();

			tracked(job);
			let records = 0;

			const queue = new RedisStreamsQueue(redisUrl, jobRegistry, keys);

			const worker = createFixtureWorker(
				redisUrl,
				overrideQueueRecorder(persistence, {
					recordFailure: async () => {
						if (++records === 1) {
							throw new Error('SQL unavailable');
						}
					},
				} as never),
				jobRegistry,
				0,
				[key],
			);

			try {
				await queue.dispatch(job, {});
				await worker.processNext();
				expect(await entries(client, key)).toHaveLength(1);
				await agePending(client, key);
				await worker.processNext();
				expect(await entries(client, key)).toEqual([]);
				expect(identities).toHaveLength(2);
				expect(identities[0]).toBe(identities[1]);
				expect(records).toBe(2);
				expect(
					await client.send('XINFO', ['CONSUMERS', streamQueueKey(key), STREAM_GROUP]),
				).toEqual([]);
			} finally {
				worker.close();
				queue.close();
			}
		});
	});

	test('malformed envelopes are quarantined atomically; invalid destination types retain recovery state', async () => {
		await fixture(async (client, keys, failedJobs, _persistence) => {
			const key = keys[1];

			const worker = createFixtureWorker(redisUrl, failedJobs as never, jobRegistry, 0, [key]);

			try {
				await client.send('XADD', [streamQueueKey(key), '*', 'payload', 'bad-json']);
				await client.set(streamDeadLetterKey(key), 'wrongtype');
				await expect(worker.processNext()).rejects.toThrow('quarantine key type');
				expect(await entries(client, key)).toHaveLength(1);
				await client.del(streamDeadLetterKey(key));
				await agePending(client, key);
				await worker.processNext();
				expect(await entries(client, key)).toEqual([]);
				const invalid = (await client.send('XRANGE', [
					streamDeadLetterKey(key),
					'-',
					'+',
				])) as Array<[string, string[]]>;

				expect(invalid).toHaveLength(1);
				expect(required(invalid[0])[1]).toContain('bad-json');
			} finally {
				worker.close();
			}
		});
	});

	test('slow healthy jobs renew; graceful stopping drains the admitted job and excludes its successor', async () => {
		await fixture(async (client, keys, failedJobs, _persistence) => {
			const key = keys[1];

			let enter!: () => void;

			let release!: () => void;

			const started = new Promise<void>((resolve) => {
				enter = resolve;
			});

			const gate = new Promise<void>((resolve) => {
				release = resolve;
			});

			let completed = 0;

			class Slow extends Job {
				async handle(_payload: object, context?: JobContext) {
					enter();
					await gate;
					expect(required(context).signal.aborted).toBe(false);
					completed++;
				}
			}

			const job = new Slow();

			tracked(job);
			const queue = new RedisStreamsQueue(redisUrl, jobRegistry, keys);

			const heartbeats = manualHeartbeats();

			const worker = createFixtureWorker(redisUrl, failedJobs as never, jobRegistry, 0, [key]);

			const renewals = observeRenewals(worker);

			const peer = createFixtureWorker(redisUrl, failedJobs as never, jobRegistry, 0, [key]);

			try {
				await queue.dispatch(job, {});
				const running = worker.processNext();

				await bounded(started, 'first Streams job');
				await expect(worker.processNext()).rejects.toThrow('already processing');

				// A slow job keeps renewing: each heartbeat refreshes the aged lease, not only the first.
				for (let heartbeat = 0; heartbeat < 2; heartbeat++) {
					await renewAgedLease(client, key, heartbeats, renewals);
					expect(await peer.processNext()).toBe(false);
				}

				expect(renewals.replies).toEqual([1, 1, 1, 1]);
				await queue.dispatch(job, {});
				worker.requestStop();
				release();
				await running;
				expect(completed).toBe(1);
				expect(await entries(client, key)).toHaveLength(1);
				expect(await worker.processNext()).toBe(false);
			} finally {
				heartbeats.restore();
				renewals.restore();
				release();
				worker.close();
				peer.close();
				queue.close();
			}
		});
	});

	test('ownership loss aborts the handler signal and prevents stale acknowledgement or failure recording', async () => {
		await fixture(async (client, keys, _failedJobs, persistence) => {
			const key = keys[1];

			let entered!: () => void;

			const started = new Promise<void>((resolve) => {
				entered = resolve;
			});

			let signal: AbortSignal | undefined;

			class Cooperative extends Job {
				async handle(_payload: object, context?: JobContext) {
					signal = required(context).signal;
					entered();
					await new Promise<void>((resolve) =>
						required(signal).addEventListener('abort', () => resolve(), { once: true }),
					);
					signal.throwIfAborted();
				}
			}

			const job = new Cooperative();

			tracked(job);
			let recorded = 0;

			const queue = new RedisStreamsQueue(redisUrl, jobRegistry, keys);

			const worker = createFixtureWorker(
				redisUrl,
				overrideQueueRecorder(persistence, {
					recordFailure: async () => {
						recorded++;
					},
				} as never),
				jobRegistry,
				0,
				[key],
			);

			try {
				await queue.dispatch(job, {});
				const running = worker.processNext();

				await started;
				const id = required((await entries(client, key))[0])[0];

				await client.send('XCLAIM', [
					streamQueueKey(key),
					STREAM_GROUP,
					'new-owner',
					'0',
					id,
					'JUSTID',
				]);
				await running;
				expect(required(signal).aborted).toBe(true);
				expect(recorded).toBe(0);
				expect(await entries(client, key)).toHaveLength(1);
			} finally {
				worker.close();
				queue.close();
			}
		});
	});

	test('idle polling does not retain consumers after repeated worker restarts', async () => {
		await fixture(async (client, keys, failedJobs, _persistence) => {
			for (let i = 0; i < 20; i++) {
				const worker = createFixtureWorker(redisUrl, failedJobs as never, jobRegistry, 0, keys);

				try {
					expect(await worker.processNext()).toBe(false);
				} finally {
					worker.close();
				}
			}

			for (const key of keys) {
				expect(
					await client.send('XINFO', ['CONSUMERS', streamQueueKey(key), STREAM_GROUP]),
				).toEqual([]);
			}
		});
	});
	test('SIGKILL leaves a recoverable pending entry with the same job identity', async () => {
		await fixture(async (client, keys, failedJobs, _persistence) => {
			const key = keys[1];

			const name = `test.killed.stream.${crypto.randomUUID()}`;

			const source = join(import.meta.dir, '../../src/core/queue');

			const script = `
        import {resolveQueueRuntimeConfig} from '../../src/core/queue/queueConfig';
import { RedisClient } from "bun";
        import { Job } from ${JSON.stringify(`${source}/index.ts`)};
        import { JobRegistry } from ${JSON.stringify(`${source}/jobRegistry.ts`)};
const jobRegistry = new JobRegistry();
        import { RedisStreamsWorker } from ${JSON.stringify(`${source}/redisStreams.ts`)};
        const client = new RedisClient(process.env.REDIS_URL);
        class Blocked extends Job { async handle(payload, context) {
          await client.set(${JSON.stringify(`${key}:started`)}, context.jobId);
          await new Promise(() => {});
        } }
        jobRegistry.register(${JSON.stringify(name)}, () => new Blocked());
        const {createQueuePersistenceFixture}=await import(${JSON.stringify(join(import.meta.dir, '../helpers/queuePersistence.ts'))});
        const persistence=await createQueuePersistenceFixture();
        await new RedisStreamsWorker(process.env.REDIS_URL, persistence.services, jobRegistry,  0, [${JSON.stringify(key)}], undefined, ${FIXTURE_VISIBILITY_MS}).processNext();
      `;

			await client.send('XADD', [
				streamQueueKey(key),
				'*',
				'payload',
				JSON.stringify({
					name,
					jobId: `${streamQueueKey(key)}/${crypto.randomUUID()}`,
					attempts: 0,
					payload: {},
				}),
			]);
			const child = Bun.spawn(['bun', '-e', script], {
				cwd: join(import.meta.dir, '../..'),
				env: { ...process.env },
				stdout: 'ignore',
				stderr: 'pipe',
			});

			try {
				const deadline = performance.now() + 3000;

				while (!(await client.get(`${key}:started`))) {
					if (performance.now() > deadline || child.exitCode !== null) {
						child.kill('SIGKILL');
						await child.exited;
						throw new Error(`Child did not start: ${await new Response(child.stderr).text()}`);
					}

					await Bun.sleep(10);
				}

				const originalId = required((await client.get(`${key}:started`)) ?? undefined);

				child.kill('SIGKILL');
				await child.exited;
				await Bun.sleep(250);
				let delivered = 0;

				class Recovered extends Job {
					async handle(_payload: object, context?: JobContext) {
						expect(required(context).jobId).toBe(originalId);
						delivered++;
					}
				}

				jobRegistry.register(name, () => new Recovered());
				const worker = createFixtureWorker(redisUrl, failedJobs as never, jobRegistry, 0, [key]);

				try {
					expect(await worker.processNext()).toBe(true);
				} finally {
					worker.close();
				}
				expect(delivered).toBe(1);
				expect(await entries(client, key)).toEqual([]);
				expect(
					await client.send('XINFO', ['CONSUMERS', streamQueueKey(key), STREAM_GROUP]),
				).toEqual([]);
			} finally {
				child.kill();
				await child.exited;
			}
		});
	}, 6000);

	test('bounded reclaim cursors eventually reach an abandoned entry beyond healthy pending jobs', async () => {
		await fixture(async (client, keys, failedJobs, _persistence) => {
			process.env.QUEUE_VISIBILITY_MS = '10000';
			const key = keys[1];

			const worker = createFixtureWorker(redisUrl, failedJobs as never, jobRegistry, 0, [key]);

			try {
				await worker.processNext();
				let executed = 0;

				class Echo extends Job {
					async handle() {
						executed++;
					}
				}

				const name = tracked(new Echo());

				let lastId = '';

				for (let i = 0; i < 65; i++) {
					lastId = String(
						await client.send('XADD', [
							streamQueueKey(key),
							'*',
							'payload',
							JSON.stringify({
								name,
								jobId: `${streamQueueKey(key)}/${crypto.randomUUID()}`,
								attempts: 0,
								payload: {},
							}),
						]),
					);
				}

				await client.send('XREADGROUP', [
					'GROUP',
					STREAM_GROUP,
					'busy',
					'COUNT',
					'65',
					'STREAMS',
					streamQueueKey(key),
					'>',
				]);
				await client.send('XCLAIM', [
					streamQueueKey(key),
					STREAM_GROUP,
					'dead',
					'0',
					lastId,
					'IDLE',
					'50000',
					'JUSTID',
				]);
				let recovered = false;

				for (let i = 0; i < 10 && !recovered; i++) {
					recovered = await worker.processNext();
				}

				expect(recovered).toBe(true);
				expect(executed).toBe(1);
				expect(await entries(client, key)).toHaveLength(64);
				const consumers = (await client.send('XINFO', [
					'CONSUMERS',
					streamQueueKey(key),
					STREAM_GROUP,
				])) as string[][];

				expect(consumers.flat()).not.toContain('dead');
			} finally {
				worker.close();
			}
		});
	});

	test('a lost acknowledgement reply leaves its atomic transition complete', async () => {
		await fixture(async (client, keys, failedJobs, _persistence) => {
			const key = keys[1];

			await client.send('XADD', [streamQueueKey(key), '*', 'payload', 'retained']);
			const lostReply = new Proxy(client, {
				get(target, property) {
					if (property === 'send') {
						return async (command: string, args: string[]) => {
							await target.send(command, args);
							throw new Error('disconnected after execution');
						};
					}

					const value = Reflect.get(target, property);

					return typeof value === 'function' ? value.bind(target) : value;
				},
			});

			const worker = createFixtureWorker(redisUrl, failedJobs as never, jobRegistry, 0, [key]);

			// Initialize without handling the malformed record.
			await client.send('XGROUP', ['CREATE', streamQueueKey(key), STREAM_GROUP, '0']);
			await client.send('XREADGROUP', [
				'GROUP',
				STREAM_GROUP,
				'owner',
				'COUNT',
				'1',
				'STREAMS',
				streamQueueKey(key),
				'>',
			]);
			const id = required((await entries(client, key))[0])[0];

			const reservation = { id, owner: 'owner', payload: 'retained' };

			try {
				await expect(
					updateStreamReservation(
						lostReply,
						key,
						reservation,
						'ack',
						undefined,
						FIXTURE_VISIBILITY_MS,
					),
				).rejects.toThrow('disconnected after execution');
				expect(await entries(client, key)).toEqual([]);
				expect(
					await updateStreamReservation(
						client,
						key,
						reservation,
						'ack',
						undefined,
						FIXTURE_VISIBILITY_MS,
					),
				).toBe(false);
			} finally {
				worker.close();
			}
		});
	});
	test('running workers stop idle polling and reset running state after startup errors', async () => {
		await fixture(async (client, keys, failedJobs, _persistence) => {
			const worker = createFixtureWorker(redisUrl, failedJobs as never, jobRegistry, 1, keys);

			try {
				expect(worker.isRunning()).toBe(false);
				const running = worker.run();

				expect(worker.isRunning()).toBe(true);
				await Bun.sleep(30);
				worker.requestStop();
				await running;
				expect(worker.isRunning()).toBe(false);
			} finally {
				worker.close();
			}
			await client.set(streamQueueKey(keys[1]), 'wrongtype');
			const invalid = createFixtureWorker(redisUrl, failedJobs as never, jobRegistry, 0, [keys[1]]);

			try {
				await expect(invalid.run()).rejects.toThrow('WRONGTYPE');
				expect(invalid.isRunning()).toBe(false);
			} finally {
				invalid.close();
			}
		});
	});

	test('forced close aborts active handlers while retaining pending work for recovery', async () => {
		await fixture(async (client, keys, failedJobs, _persistence) => {
			const key = keys[1];

			let entered!: () => void;

			const started = new Promise<void>((resolve) => {
				entered = resolve;
			});

			class Cooperative extends Job {
				async handle(_payload: object, context?: JobContext) {
					const signal = required(context).signal;

					entered();
					await new Promise<void>((resolve) =>
						signal.addEventListener('abort', () => resolve(), { once: true }),
					);
					signal.throwIfAborted();
				}
			}

			const job = new Cooperative();

			tracked(job);
			const queue = new RedisStreamsQueue(redisUrl, jobRegistry, keys);

			const worker = createFixtureWorker(redisUrl, failedJobs as never, jobRegistry, 0, [key]);

			try {
				await queue.dispatch(job, {});
				const running = worker.processNext();

				await started;
				worker.close();
				await running;
				expect(await entries(client, key)).toHaveLength(1);
			} finally {
				queue.close();
				worker.close();
			}
		});
	});
	test('Redis renewal permission failure aborts ownership without acknowledging the pending entry', async () => {
		await fixture(async (client, keys, _failedJobs, persistence) => {
			const key = keys[1];

			const user = `stream-test-${crypto.randomUUID()}`;

			const password = crypto.randomUUID();

			await client.send('ACL', ['SETUSER', user, 'on', `>${password}`, '~*', '+@all']);
			const url = new URL(redisUrl);

			url.username = user;
			url.password = password;
			let entered!: () => void;

			const started = new Promise<void>((resolve) => {
				entered = resolve;
			});

			let aborted = false;

			class Cooperative extends Job {
				async handle(_payload: object, context?: JobContext) {
					const signal = required(context).signal;

					entered();
					await new Promise<void>((resolve) =>
						signal.addEventListener('abort', () => resolve(), { once: true }),
					);
					aborted = signal.aborted;
					signal.throwIfAborted();
				}
			}

			const job = new Cooperative();

			tracked(job);
			const queue = new RedisStreamsQueue(redisUrl, jobRegistry, keys);

			let recorded = 0;

			const worker = createFixtureWorker(
				url.toString(),
				overrideQueueRecorder(persistence, {
					recordFailure: async () => {
						recorded++;
					},
				} as never),
				jobRegistry,
				0,
				[key],
			);

			const originalError = console.error;

			const logged: unknown[][] = [];

			console.error = (...args: unknown[]) => {
				logged.push(args);
			};

			try {
				await queue.dispatch(job, {});
				const running = worker.processNext();

				await started;
				await client.send('ACL', ['SETUSER', user, '-eval']);
				await running;
				expect(aborted).toBe(true);
				expect(
					logged.some(
						(args) => JSON.parse(String(args[0])).message === 'Queue lease renewal failed',
					),
				).toBe(true);
				expect(recorded).toBe(0);
				expect(await entries(client, key)).toHaveLength(1);
			} finally {
				console.error = originalError;
				worker.close();
				queue.close();
				await client.send('ACL', ['DELUSER', user]);
			}
		});
	});
});

test('Streams workers keep same-name factories owned and construct only admitted jobs', async () => {
	await fixture(async (_client, keys, services) => {
		const a = new JobRegistry(),
			b = new JobRegistry();

		const seen: string[] = [];

		let createdA = 0,
			createdB = 0;

		class Owned extends Job {
			static override readonly jobName = 'same-owned-name';
			async handle() {
				throw new Error('Producer instance must not run');
			}
		}

		a.register(Owned.jobName, () => {
			createdA++;

			return {
				handle: async () => {
					seen.push('A');
				},
			};
		});
		b.register(Owned.jobName, () => {
			createdB++;

			return {
				handle: async () => {
					seen.push('B');
				},
			};
		});
		const queue = new RedisStreamsQueue(redisUrl, a, keys);

		const workerA = createFixtureWorker(redisUrl, services, a, 0, keys);

		const workerB = createFixtureWorker(redisUrl, services, b, 0, keys);

		try {
			await queue.dispatch(new Owned(), {});
			expect(await workerA.processNext()).toBe(true);
			await queue.dispatch(new Owned(), {});
			expect(await workerB.processNext()).toBe(true);
			expect(seen).toEqual(['A', 'B']);
			expect([createdA, createdB]).toEqual([1, 1]);
		} finally {
			workerA.close();
			workerB.close();
			queue.close();
		}
	});
});
