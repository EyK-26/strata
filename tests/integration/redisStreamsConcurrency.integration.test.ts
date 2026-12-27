import { describe, expect, test } from 'bun:test';

import { RedisClient } from 'bun';

import { classifyPostgresFailure, PersistenceError } from '#core/database/errors';
import { createQueueWorker } from '#core/queue/createAppQueue';
import { Job, type JobContext } from '#core/queue/index';
import { JobRegistry } from '#core/queue/jobRegistry';
import { createQueueWorkerTransport } from '#core/queue/queueWorkerTransport';
import {
	RedisStreamsWorker,
	STREAM_GROUP,
	streamDeadLetterKey,
	streamQueueKey,
	streamRetryKey,
} from '#core/queue/redisQueue';
import { streamControlKey } from '#core/queue/redisStreamsProtocol';
import { createApplication } from '#core/runtime/application';

import { bounded, deferred } from '../fixtures/applicationOwnershipSupport';
import { createQueuePersistenceFixture, overrideQueueRecorder } from '../helpers/queuePersistence';

const redisUrl = process.env.REDIS_URL?.trim() ?? '';

function latch() {
	let release!: () => void;

	const promise = new Promise<void>((resolve) => {
		release = resolve;
	});

	return { promise, release };
}

async function until(predicate: () => boolean | Promise<boolean>): Promise<void> {
	const deadline = performance.now() + 5000;

	while (!(await predicate())) {
		if (performance.now() > deadline) {
			throw new Error('Queue concurrency condition did not settle.');
		}

		await Bun.sleep(5);
	}
}

const visibilityMs = 120;

async function fixture(
	work: (context: {
		client: RedisClient;
		key: string;
		keys: [string, string, string];
		registry: JobRegistry;
		persistence: Awaited<ReturnType<typeof createQueuePersistenceFixture>>;
		worker: RedisStreamsWorker;
		add(payload: object, extra?: object): Promise<unknown>;
	}) => Promise<void>,
) {
	const prefix = `streams-concurrency-${crypto.randomUUID()}`;

	const keys: [string, string, string] = [`${prefix}:h`, `${prefix}:d`, `${prefix}:l`];

	const client = new RedisClient(redisUrl);

	const persistence = await createQueuePersistenceFixture();

	const registry = new JobRegistry();

	const worker = createQueueWorker(redisUrl, persistence.services, registry, {
		runtime: { queueKeys: keys, visibilityMs, concurrency: 2 },
		retryPolicy: { maxAttempts: 1, backoffMs: 0 },
	});

	try {
		await work({
			client,
			key: keys[0],
			keys,
			registry,
			persistence,
			worker,
			add: (payload, extra = {}) =>
				client.send('XADD', [
					streamQueueKey(keys[0]),
					'*',
					'payload',
					JSON.stringify({
						jobId: crypto.randomUUID(),
						name: 'bounded',
						payload,
						attempts: 0,
						...extra,
					}),
				]),
		});
	} finally {
		worker.close();
		for (const key of keys) {
			await client.del(streamQueueKey(key), streamDeadLetterKey(key), streamRetryKey(key));
		}

		client.close();
		expect((await persistence.close()).successful).toBe(true);
	}
}

describe.skipIf(!redisUrl)('Redis Streams bounded concurrency', () => {
	test('transport captures its override and drains all slots', async () => {
		await fixture(async ({ registry, persistence, add, client, key, keys }) => {
			const gate = latch();

			let started = 0;

			let finished = 0;

			registry.register(
				'bounded',
				() =>
					new (class extends Job {
						async handle() {
							started++;
							await gate.promise;
							finished++;
						}
					})(),
			);
			const runtime = {
				queueKeys: keys,
				visibilityMs: 120,
				concurrency: 1,
			};

			const options = {
				redisUrl,
				registry,
				queueServices: persistence.services,
				runtime,
				retryPolicy: { maxAttempts: 1, backoffMs: 0 },
				concurrency: 2,
			};

			for (const concurrency of [0, 257, null]) {
				expect(() =>
					createQueueWorker('invalid', persistence.services, registry, {
						runtime,
						concurrency: concurrency as never,
					}),
				).toThrow('concurrency');
				expect(() =>
					createQueueWorkerTransport({ ...options, concurrency: concurrency as never }),
				).toThrow('concurrency');
			}

			const transport = createQueueWorkerTransport(options);

			options.concurrency = 1;
			runtime.concurrency = 1;
			const application = createApplication({ providers: [], transports: [transport.transport] });

			await application.start();
			await add({});
			await add({});
			const run = transport.start();

			try {
				await until(() => started === 2);
				const stop = application.stop();

				expect(finished).toBe(0);
				await expect(transport.processNext()).rejects.toThrow('bounded admission');
				gate.release();
				await run;
				expect((await stop).successful).toBe(true);
				expect(finished).toBe(2);
				// Nothing is left behind: both entries are acknowledged and deleted.
				expect(Number(await client.send('XLEN', [streamQueueKey(key)]))).toBe(0);
				expect(
					Number((await client.send('XPENDING', [streamQueueKey(key), STREAM_GROUP]))[0]),
				).toBe(0);
			} finally {
				gate.release();
				expect((await application.stop()).successful).toBe(true);
				await run;
			}
		});
	});

	test('bounds reservations, renews independent owners and drains', async () => {
		await fixture(async ({ worker, registry, add, client, key }) => {
			const gate = latch();

			const signals: AbortSignal[] = [];

			let started = 0;

			let finished = 0;

			registry.register(
				'bounded',
				() =>
					new (class extends Job {
						async handle(_payload: object, context?: JobContext) {
							if (!context) {
								throw new Error('Expected attempt context');
							}

							signals.push(context.signal);
							started++;
							await gate.promise;
							finished++;
						}
					})(),
			);
			await add({});
			await add({});
			const untouched = await add({});

			const run = worker.run();

			try {
				await until(() => started === 2);
				await expect(worker.run()).rejects.toThrow('already running');
				await expect(worker.processNext()).rejects.toThrow('already processing');
				await Bun.sleep(300);
				const pending = (await client.send('XPENDING', [
					streamQueueKey(key),
					STREAM_GROUP,
					'-',
					'+',
					'10',
				])) as Array<[string, string, number, number]>;

				// Delivery count alone cannot show whether either heartbeat has stopped.
				expect(pending).toHaveLength(2);
				for (const [, owner, idle] of pending) {
					expect(Number(idle), 'Reservation expired for ' + owner).toBeLessThan(visibilityMs);
				}

				expect(signals.map((signal) => signal.reason)).toEqual([undefined, undefined]);
				expect(new Set(pending.map((entry) => entry[1])).size).toBe(2);
				expect(pending.every((entry) => Number(entry[3]) === 1)).toBe(true);
				expect(started).toBe(2);
				worker.requestStop();
				expect(finished).toBe(0);
				expect(worker.isRunning()).toBe(true);
				gate.release();
				await run;
				expect(finished).toBe(2);
				expect(worker.isRunning()).toBe(false);
				expect(signals.map((signal) => signal.reason)).toEqual([undefined, undefined]);
				expect(
					await client.send('XPENDING', [streamQueueKey(key), STREAM_GROUP, '-', '+', '10']),
				).toEqual([]);
				expect(
					await client.send('XRANGE', [streamQueueKey(key), String(untouched), String(untouched)]),
				).toHaveLength(1);
				expect(Number(await client.send('XLEN', [streamQueueKey(key)]))).toBe(1);
				await expect(worker.processNext()).resolves.toBe(false);
			} finally {
				worker.requestStop();
				gate.release();
				await run;
			}
		});
	});

	test('refills freed slots without exceeding the per-run bound', async () => {
		await fixture(async ({ worker, registry, add, client, key }) => {
			const gates = [latch(), latch(), latch()];

			let started = 0;

			let active = 0;

			let peak = 0;

			registry.register(
				'bounded',
				() =>
					new (class extends Job<{ index: number }> {
						async handle(payload: { index: number }) {
							started++;
							active++;
							peak = Math.max(peak, active);
							try {
								await gates[payload.index]?.promise;
							} finally {
								active--;
							}
						}
					})(),
			);
			for (let index = 0; index < 3; index++) {
				await add({ index });
			}

			const run = worker.run();

			try {
				await until(() => started === 2);
				gates[0]?.release();
				await until(() => started === 3);
				expect(active).toBe(2);
				expect(peak).toBe(2);
				worker.requestStop();
				for (const gate of gates) {
					gate.release();
				}

				await run;
				expect(active).toBe(0);
				expect(Number(await client.send('XLEN', [streamQueueKey(key)]))).toBe(0);
			} finally {
				worker.requestStop();
				for (const gate of gates) {
					gate.release();
				}

				await run;
			}
		});
	});

	test('bounded processNext stays exactly one and excludes a concurrent run', async () => {
		await fixture(async ({ worker, registry, add, client, key }) => {
			const gate = latch();

			let started = 0;

			registry.register(
				'bounded',
				() =>
					new (class extends Job {
						async handle() {
							started++;
							await gate.promise;
						}
					})(),
			);
			await add({});
			await add({});
			const poll = worker.processNext();

			try {
				await until(() => started === 1);
				await expect(worker.processNext()).rejects.toThrow('already processing');
				await expect(worker.run()).rejects.toThrow('already running');
				gate.release();
				await expect(poll).resolves.toBe(true);
				expect(started).toBe(1);
				expect(Number(await client.send('XLEN', [streamQueueKey(key)]))).toBe(1);
			} finally {
				gate.release();
				await poll;
			}
		});
	});

	test('forced close aborts every slot and retains claims for a new worker', async () => {
		await fixture(async ({ worker, registry, add, client, key, persistence }) => {
			const signals: AbortSignal[] = [];

			const stream = streamQueueKey(key);

			registry.register(
				'bounded',
				() =>
					new (class extends Job {
						async handle(_payload: object, context?: JobContext) {
							if (!context) {
								throw new Error('Expected attempt context');
							}

							signals.push(context.signal);
							await new Promise<void>((resolve) => {
								context.signal.addEventListener('abort', () => resolve(), { once: true });
							});
						}
					})(),
			);
			const jobIds: string[] = [crypto.randomUUID(), crypto.randomUUID()];

			const ids = [
				String(await add({}, { jobId: jobIds[0] })),
				String(await add({}, { jobId: jobIds[1] })),
			];

			const run = worker.run();

			try {
				await until(() => signals.length === 2);
				worker.close();
				await run;
				expect(signals.every((signal) => signal.aborted)).toBe(true);
				expect(Number(await client.send('XLEN', [stream]))).toBe(2);
				const recovered: string[] = [];

				const recoveryRegistry = new JobRegistry();

				const recoveryVisibilityMs = 30;

				const recovery = new RedisStreamsWorker(
					redisUrl,
					persistence.services,
					recoveryRegistry,
					0,
					[key],
					{ maxAttempts: 1, backoffMs: 0 },
					recoveryVisibilityMs,
					2,
				);

				try {
					const connection = Object.getOwnPropertyDescriptor(recovery, 'client')?.value;

					const owner = Object.getOwnPropertyDescriptor(recovery, 'owner')?.value;

					if (!(connection instanceof RedisClient) || typeof owner !== 'string') {
						throw new Error('Expected a native recovery connection and consumer');
					}

					const refreshOwnedLease = `
local pending = redis.call('XPENDING', KEYS[1], ARGV[1], ARGV[2], ARGV[2], 1)
if #pending == 0 or pending[1][2] ~= ARGV[3] then return {} end
return redis.call('XCLAIM', KEYS[1], ARGV[1], ARGV[3], 0, ARGV[2], 'JUSTID')
`;

					recoveryRegistry.register(
						'bounded',
						() =>
							new (class extends Job {
								async handle(_payload: object, context?: JobContext) {
									const id = context && ids[jobIds.indexOf(context.jobId)];

									if (!id) {
										throw new Error('Expected a claimed Streams entry');
									}

									// Refresh on the same connection at the end of the fixture handler
									// so its 30 ms lease does not depend on host scheduling during admission.
									const refreshed = await connection.send('EVAL', [
										refreshOwnedLease,
										'1',
										stream,
										STREAM_GROUP,
										id,
										owner,
									]);

									expect(refreshed).toEqual([id]);
									recovered.push(id);
								}
							})(),
					);
					await until(async () => {
						const pending = await client.send('XPENDING', [stream, STREAM_GROUP, '-', '+', '2']);

						return (
							Array.isArray(pending) &&
							pending.length === 2 &&
							pending.every(
								(entry, index) =>
									entry[0] === ids[index] && Number(entry[2]) >= recoveryVisibilityMs,
							)
						);
					});
					await expect(recovery.processNext()).resolves.toBe(true);
					await expect(recovery.processNext()).resolves.toBe(true);
					expect(recovered).toEqual(ids);
					expect(Number(await client.send('XLEN', [stream]))).toBe(0);
					expect(await persistence.services.listRecent()).toEqual([]);
				} finally {
					recovery.close();
				}
			} finally {
				worker.close();
				await run;
			}
		});
	});

	test('one expired lease retains only that claim and the untouched job until recovery', async () => {
		await fixture(async ({ worker, registry, add, client, key, persistence }) => {
			const gate = latch();

			const signals: AbortSignal[] = [];

			registry.register(
				'bounded',
				() =>
					new (class extends Job {
						async handle(_payload: object, context?: JobContext) {
							if (!context) {
								throw new Error('Expected attempt context');
							}

							signals.push(context.signal);
							await gate.promise;
						}
					})(),
			);

			const expired = String(await add({ slot: 1 }));

			await add({ slot: 2 });
			const untouched = String(await add({ slot: 3 }));

			const stream = streamQueueKey(key);

			const run = worker.run();

			try {
				await until(() => signals.length === 2);
				worker.requestStop();
				const pending = await client.send('XPENDING', [
					stream,
					STREAM_GROUP,
					expired,
					expired,
					'1',
				]);

				if (
					!Array.isArray(pending) ||
					!Array.isArray(pending[0]) ||
					typeof pending[0][1] !== 'string'
				) {
					throw new Error('Expected a pending Redis owner');
				}

				// Simulate one stalled heartbeat without sleeping or transferring ownership.
				const owner = pending[0][1];

				expect(
					await client.send('XCLAIM', [
						stream,
						STREAM_GROUP,
						owner,
						'0',
						expired,
						'IDLE',
						String(visibilityMs),
						'JUSTID',
					]),
				).toEqual([expired]);
				await until(() => signals.some((signal) => signal.aborted));
				expect(signals.filter((signal) => signal.aborted)).toHaveLength(1);
				gate.release();
				await run;
				expect(await client.send('XPENDING', [stream, STREAM_GROUP, '-', '+', '10'])).toEqual([
					[expired, owner, expect.anything(), expect.anything()],
				]);
				expect(Number(await client.send('XLEN', [stream]))).toBe(2);
				expect(await client.send('XRANGE', [stream, untouched, untouched])).toHaveLength(1);

				const replayed: number[] = [];

				const recoveryRegistry = new JobRegistry();

				recoveryRegistry.register(
					'bounded',
					() =>
						new (class extends Job<{ slot: number }> {
							async handle(payload: { slot: number }) {
								replayed.push(payload.slot);
							}
						})(),
				);
				const recovery = new RedisStreamsWorker(
					redisUrl,
					persistence.services,
					recoveryRegistry,
					0,
					[key],
					{ maxAttempts: 1, backoffMs: 0 },
					visibilityMs,
					2,
				);

				try {
					await expect(recovery.processNext()).resolves.toBe(true);
					await expect(recovery.processNext()).resolves.toBe(true);
					expect(replayed).toEqual([1, 3]);
					expect(Number(await client.send('XLEN', [stream]))).toBe(0);
				} finally {
					recovery.close();
				}
			} finally {
				worker.requestStop();
				gate.release();
				await run;
			}
		});
	});

	test('lease loss aborts only its slot and preserves the foreign owner', async () => {
		await fixture(async ({ worker, registry, add, client, key }) => {
			const gate = latch();

			const signals: AbortSignal[] = [];

			registry.register(
				'bounded',
				() =>
					new (class extends Job {
						async handle(_payload: object, context?: JobContext) {
							if (!context) {
								throw new Error('Expected attempt context');
							}

							signals.push(context.signal);
							await Promise.race([
								gate.promise,
								new Promise<void>((resolve) => {
									context.signal.addEventListener(
										'abort',
										() => {
											worker.requestStop();
											resolve();
										},
										{ once: true },
									);
								}),
							]);
						}
					})(),
			);
			await add({});
			await add({});
			const run = worker.run();

			try {
				await until(() => signals.length === 2);
				const pending = (await client.send('XPENDING', [
					streamQueueKey(key),
					STREAM_GROUP,
					'-',
					'+',
					'10',
				])) as Array<[string, string, number, number]>;

				const first = pending[0];

				if (!first) {
					throw new Error('Missing pending attempt');
				}

				await client.send('XCLAIM', [
					streamQueueKey(key),
					STREAM_GROUP,
					'foreign-owner',
					'0',
					first[0],
					'JUSTID',
				]);
				await until(() => signals.some((signal) => signal.aborted));
				expect(signals.filter((signal) => signal.aborted)).toHaveLength(1);
				gate.release();
				await run;
				const retained = (await client.send('XPENDING', [
					streamQueueKey(key),
					STREAM_GROUP,
					'-',
					'+',
					'10',
				])) as Array<[string, string, number, number]>;

				expect(retained).toHaveLength(1);
				expect(retained[0]?.[0]).toBe(first[0]);
				expect(retained[0]?.[1]).toBe('foreign-owner');
			} finally {
				worker.requestStop();
				gate.release();
				await run;
			}
		});
	});

	test('handler failures and malformed attempts settle independently', async () => {
		await fixture(async ({ worker, registry, add, client, key, persistence }) => {
			let handled = 0;

			registry.register(
				'bounded',
				() =>
					new (class extends Job<{ fail?: boolean }> {
						override readonly maxAttempts = 1;

						async handle(payload: { fail?: boolean }) {
							if (payload.fail) {
								throw new Error('Expected concurrent handler failure');
							}

							handled++;
							worker.requestStop();
						}
					})(),
			);
			await add({}, { attempts: -1 });
			await add({ fail: true });
			await add({});
			await worker.run();
			expect(handled).toBe(1);
			expect(Number(await client.send('XLEN', [streamDeadLetterKey(key)]))).toBe(1);
			expect(Number(await client.send('XLEN', [streamQueueKey(key)]))).toBe(0);
			const failures = await persistence.services.listRecent();

			expect(failures).toHaveLength(1);
			expect(failures[0]?.exception).toContain('Expected concurrent handler failure');
		});
	});

	test('concurrent terminal failures are retained once and every attempt is joined', async () => {
		await fixture(async ({ client, key, keys, registry, persistence, add }) => {
			const entered = deferred();

			const release = deferred();

			const errors = [new Error('first terminal failure'), new Error('second terminal failure')];

			let recording = 0;

			let settled = 0;

			let constructed = 0;

			registry.register('bounded', () => {
				constructed++;
				throw new Error('Expired work constructed a handler');
			});
			const worker = createQueueWorker(
				redisUrl,
				overrideQueueRecorder(persistence, {
					async recordFailure() {
						const index = recording++;

						if (recording === 2) {
							entered.resolve();
						}

						await release.promise;
						settled++;
						throw errors[index];
					},
				}),
				registry,
				{
					runtime: { queueKeys: keys, visibilityMs: 60000, concurrency: 2 },
					retryPolicy: { maxAttempts: 1, backoffMs: 0 },
				},
			);

			await add({}, { deadlineAtMs: 1 });
			await add({}, { deadlineAtMs: 1 });
			await add({}, { deadlineAtMs: 1 });
			const outcome = worker.run().then(
				() => ({ error: undefined }),
				(error: unknown) => ({ error }),
			);

			try {
				await bounded(entered.promise);
				expect(worker.isRunning()).toBe(true);
				expect(recording).toBe(2);
				expect(settled).toBe(0);
				release.resolve();
				const result = await bounded(outcome);

				expect(result.error).toBeInstanceOf(AggregateError);

				if (!(result.error instanceof AggregateError)) {
					throw new Error('Concurrent failures were not aggregated');
				}

				expect(result.error.errors).toHaveLength(2);
				for (const error of errors) {
					expect(result.error.errors).toContain(error);
				}

				expect(settled).toBe(2);
				expect(constructed).toBe(0);
				expect(worker.isRunning()).toBe(false);
				expect(Number(await client.send('XLEN', [streamQueueKey(key)]))).toBe(3);
				const pending = await client.send('XPENDING', [streamQueueKey(key), STREAM_GROUP]);

				expect(Number(pending[0])).toBe(2);
				expect(await persistence.services.listRecent()).toEqual([]);
			} finally {
				release.resolve();
				worker.close();
				await outcome;
			}
		});
	});

	for (const state of ['cancelled', 'expired'] as const) {
		test(`a worker waits for the database that is to store a failure of a job that is ${state}`, async () => {
			await fixture(async ({ client, key, keys, registry, persistence, add }) => {
				const jobId = `${streamQueueKey(key)}/${crypto.randomUUID()}`;

				const control = streamControlKey(key, jobId);

				const siblingStarted = deferred();

				const storedAgain = deferred();

				let siblingAborted = false;

				let attempts = 0;

				registry.register(
					'bounded',
					() =>
						new (class extends Job {
							async handle(_payload: object, context?: JobContext) {
								siblingStarted.resolve();
								await storedAgain.promise;
								siblingAborted = context?.signal.aborted ?? true;
							}
						})(),
				);
				const worker = createQueueWorker(
					redisUrl,
					{
						...persistence.services,
						async recordFailure(input) {
							await siblingStarted.promise;

							if (++attempts === 1) {
								throw new PersistenceError('DATABASE_UNAVAILABLE', {
									cause: Object.assign(new Error('timed out'), {
										code: 'ERR_POSTGRES_POOL_TIMEOUT',
									}),
								});
							}

							const record = await persistence.services.recordFailure(input);

							worker.requestStop();
							storedAgain.resolve();

							return record;
						},
					},
					registry,
					{ runtime: { queueKeys: keys, visibilityMs, concurrency: 2 } },
				);

				try {
					await client.send('HSET', [control, 'state', 'cancelled']);
					await add(
						{},
						state === 'cancelled' ? { jobId, cancellable: true } : { jobId, deadlineAtMs: 1 },
					);
					await add({});
					await bounded(worker.run());

					expect(attempts).toBe(2);
					expect(siblingAborted).toBe(false);
					expect(await persistence.services.listRecent()).toMatchObject([
						{
							job_id: jobId,
							exception:
								state === 'cancelled' ? 'Streams job cancelled' : 'Streams job deadline exceeded',
						},
					]);
					expect(worker.connectionMetrics()).toEqual({ outages: 0, unavailable: false });
					expect(Number(await client.send('XLEN', [streamQueueKey(key)]))).toBe(0);
				} finally {
					storedAgain.resolve();
					worker.close();
					await client.del(control);
				}
			});
		});
	}

	test('an infrastructure failure aborts and joins siblings before rejecting the run', async () => {
		await fixture(async ({ worker, registry, add, client, key, persistence }) => {
			const gate = latch();

			let signal: AbortSignal | undefined;

			let drained = false;

			registry.register(
				'bounded',
				() =>
					new (class extends Job {
						async handle(_payload: object, context?: JobContext) {
							signal = context?.signal;
							await gate.promise;
							drained = true;
						}
					})(),
			);
			await add({});
			const outcome = worker.run().then(
				() => ({ error: undefined }),
				(error: unknown) => ({ error }),
			);

			try {
				await until(() => signal !== undefined);
				await persistence.run((db) => db.execute({ text: 'DROP TABLE failed_job', params: [] }));
				await add({}, { deadlineAtMs: Date.now() - 60000 });
				await until(() => signal?.aborted === true);
				expect(drained).toBe(false);
				expect(worker.isRunning()).toBe(true);
				gate.release();
				const result = await outcome;

				expect(result.error).toMatchObject({ code: 'DATABASE_OPERATION_FAILED' });
				expect(classifyPostgresFailure(result.error)?.sqlState).toBe('42P01');
				expect(drained).toBe(true);
				expect(worker.isRunning()).toBe(false);
				expect(Number(await client.send('XLEN', [streamQueueKey(key)]))).toBe(2);
			} finally {
				worker.requestStop();
				gate.release();
				await outcome;
			}
		});
	});
});
