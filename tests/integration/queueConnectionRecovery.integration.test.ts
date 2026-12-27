import { expect, spyOn, test } from 'bun:test';

import { runWithLogger } from '#core/logging/logger';
import { Job, type JobContext } from '#core/queue/index';
import { JobRegistry } from '#core/queue/jobRegistry';
import { readRedisQueueSnapshot } from '#core/queue/queueMetrics';

const jobRegistry = new JobRegistry();

import { RedisClient } from 'bun';

import { createQueueWorker } from '#core/queue/publicQueue';
import { RedisStreamsWorker, STREAM_GROUP, streamQueueKey } from '#core/queue/redisQueue';

import { bounded, deferred } from '../fixtures/applicationOwnershipSupport';
import { overrideQueueRecorder, withQueuePersistence } from '../helpers/queuePersistence';
import { startScriptedRedis } from '../helpers/scriptedRedisServer';

const url = process.env.REDIS_URL ?? 'redis://localhost:6379';

function connection(worker: object): RedisClient {
	const client = Object.getOwnPropertyDescriptor(worker, 'client')?.value;

	if (!(client instanceof RedisClient)) {
		throw new Error('Missing native worker connection');
	}

	return client;
}

for (const boundary of ['poll', 'ack'] as const) {
	test(`Streams run recovers native connection closure at ${boundary} without losing admitted work`, async () => {
		const key = `queue-recovery-${crypto.randomUUID()}`;

		const oracle = new RedisClient(url);

		await withQueuePersistence(async ({ services: failedJobs }) => {
			const worker = new RedisStreamsWorker(url, failedJobs, jobRegistry, 0, [key], undefined, 200);

			let effects = 0;

			class Effect extends Job {
				override async handle() {
					effects++;
					expect(worker.isRunning()).toBe(true);

					if (boundary === 'ack' && effects === 1) {
						connection(worker).close();
					} else {
						worker.requestStop();
					}
				}
			}

			const job = new Effect();

			const name = `test.recovery.${crypto.randomUUID()}`;

			const warnings: string[] = [];

			jobRegistry.register(name, () => job);
			jobRegistry.track(name, job);
			// Producer uses priority keys; explicitly copy only this fixture envelope
			// into the worker's isolated key, independent of shared queue namespaces.
			const encoded = JSON.stringify({
				jobId: crypto.randomUUID(),
				name,
				payload: {},
				attempts: 0,
			});

			try {
				await oracle.send('XADD', [streamQueueKey(key), '*', 'payload', encoded]);

				const original = connection(worker);

				if (boundary === 'poll') {
					await original.connect();
					original.close();
				}

				const watchdog = setTimeout(() => worker.close(), 5000);

				try {
					await runWithLogger(
						{
							debug() {},
							info() {},
							error() {},
							warn(message) {
								warnings.push(message);

								if (message === 'Queue Redis connection lost') {
									expect(worker.connectionMetrics()).toEqual({ outages: 1, unavailable: true });
								}
							},
						},
						() => worker.run(),
					);
				} finally {
					clearTimeout(watchdog);
				}
				expect(effects).toBe(boundary === 'ack' ? 2 : 1);
				expect(connection(worker)).not.toBe(original);
				const queueKeys: [string, string, string] = [key + '-high', key, key + '-low'];

				const snapshot = await readRedisQueueSnapshot(url, { queueKeys });

				expect(worker.connectionMetrics()).toEqual({ outages: 1, unavailable: false });
				expect(await failedJobs.countForMetrics()).toBe(0);
				expect(snapshot.priorities[1]?.unfinished).toBe(0);
				expect(JSON.stringify(snapshot)).not.toContain(key);
				expect(JSON.stringify(snapshot)).not.toContain(name);
				expect(worker.isRunning()).toBe(false);
				expect(warnings).toEqual([
					'Queue Redis connection lost',
					'Queue Redis connection recovered',
				]);
				expect(worker.connectionMetrics()).toEqual({ outages: 1, unavailable: false });
				expect(Number(await oracle.send('XLEN', [streamQueueKey(key)]))).toBe(0);
			} finally {
				worker.close();
				await oracle.del(streamQueueKey(key), `${streamQueueKey(key)}:invalid`);
				oracle.close();
			}
		});
	}, 10000);
}

test('Streams counts each Redis outage without flooding warnings during a short flap', async () => {
	await withQueuePersistence(async ({ services }) => {
		const key = `queue-flapping-${crypto.randomUUID()}`;

		const registry = new JobRegistry();

		const worker = new RedisStreamsWorker(url, services, registry, 0, [key], undefined, 200);

		const oracle = new RedisClient(url);

		const warnings: string[] = [];

		let attempts = 0;

		registry.register(
			'flapping',
			() =>
				new (class extends Job {
					async handle() {
						if (++attempts <= 2) {
							connection(worker).close();
						} else {
							worker.requestStop();
						}
					}
				})(),
		);

		try {
			await oracle.send('XADD', [
				streamQueueKey(key),
				'*',
				'payload',
				JSON.stringify({ jobId: crypto.randomUUID(), attempts: 0, name: 'flapping', payload: {} }),
			]);
			await runWithLogger(
				{
					debug() {},
					info() {},
					error() {},
					warn(message) {
						warnings.push(message);
					},
				},
				() => worker.run(),
			);
			expect(attempts).toBe(3);
			expect(worker.connectionMetrics()).toEqual({ outages: 2, unavailable: false });
			expect(warnings).toEqual(['Queue Redis connection lost', 'Queue Redis connection recovered']);
		} finally {
			worker.close();
			await oracle.del(streamQueueKey(key));
			oracle.close();
		}
	});
});

test('Streams explicit close during reconnection backoff stays terminal', async () => {
	await withQueuePersistence(async ({ services: failedJobs }) => {
		const worker = new RedisStreamsWorker(url, failedJobs, jobRegistry);

		const original = connection(worker);

		await original.connect();
		original.close();
		const running = worker.run();

		await Bun.sleep(50);
		worker.close();
		await running;
		expect(connection(worker)).toBe(original);
		expect(worker.isRunning()).toBe(false);
	});
});
for (const error of [
	null,
	'plain failure',
	new Error('protocol failure'),
	Object.assign(new Error('NOPERM'), { code: 'ERR_REDIS_AUTHENTICATION_FAILED' }),
]) {
	test(`Streams non-connection failures remain fatal: ${String(error)}`, async () => {
		await withQueuePersistence(async ({ services: failedJobs }) => {
			const key = `queue-admission-failure-${crypto.randomUUID()}`;

			const oracle = new RedisClient(url);

			const worker = new RedisStreamsWorker(
				url,
				{
					...failedJobs,
					admit: () => {
						throw error;
					},
				},
				jobRegistry,
				0,
				[key],
			);

			try {
				await oracle.send('XADD', [
					streamQueueKey(key),
					'*',
					'payload',
					JSON.stringify({
						name: 'failure',
						payload: {},
						attempts: 0,
						jobId: 'failure',
						cancellable: true,
					}),
				]);
				await expect(worker.run()).rejects.toBe(error);
				expect(worker.isRunning()).toBe(false);
				expect(Number(await oracle.send('XLEN', [streamQueueKey(key)]))).toBe(1);
			} finally {
				worker.close();
				await oracle.del(streamQueueKey(key));
				oracle.close();
			}
		});
	});
}

function response(values: readonly string[]): string {
	return (
		`*${values.length}\r\n` +
		values.map((value) => `$${Buffer.byteLength(value)}\r\n${value}\r\n`).join('')
	);
}

function reserved(name: string, id: string, extra: object = {}, deliveries = 1): string {
	return response([
		'1',
		'1',
		id,
		JSON.stringify({ jobId: crypto.randomUUID(), name, payload: {}, attempts: 0, ...extra }),
		String(deliveries),
		'0-0',
	]);
}

test('a failed terminal write at the delivery limit still cannot quarantine a lost lease', async () => {
	await withQueuePersistence(async (persistence) => {
		const marker = new Error('Terminal persistence unavailable');

		const server = startScriptedRedis((command) => {
			if (command[0] === 'TIME') {
				return response(['1234', '0']);
			}

			if (command[0] === 'EVAL' && command[2] === '2') {
				return reserved('expired', '1-0', { deadlineAtMs: 1 }, 5);
			}

			if (command[0] === 'EVAL') {
				return command[10] === 'renew' ? ':1\r\n' : ':0\r\n';
			}

			return '+OK\r\n';
		});

		const worker = new RedisStreamsWorker(
			server.url,
			overrideQueueRecorder(persistence, {
				async recordFailure() {
					throw marker;
				},
			}),
			new JobRegistry(),
			0,
			['lost-lease'],
		);

		try {
			await expect(worker.processNext()).rejects.toBe(marker);
			expect(
				server.commands
					.filter((command) => command[0] === 'EVAL' && command[2] === '3')
					.map((command) => command[10]),
			).toEqual(['renew', 'quarantine']);
		} finally {
			worker.close();
			server.stop();
		}
	});
});

test('Redis loss during a heartbeat aborts the attempt and records one outage', async () => {
	await withQueuePersistence(async ({ services }) => {
		const key = `queue-renewal-loss-${crypto.randomUUID()}`;

		const registry = new JobRegistry();

		const entered = deferred();

		const aborted = deferred();

		const oracle = new RedisClient(url);

		const worker = new RedisStreamsWorker(url, services, registry, 0, [key], undefined, 200);

		let attempts = 0;

		registry.register(
			'lease',
			() =>
				new (class extends Job {
					async handle(_payload: object, context?: JobContext) {
						if (++attempts === 2) {
							worker.requestStop();

							return;
						}

						if (!context) {
							throw new Error('Missing execution context');
						}

						context.signal.addEventListener('abort', () => aborted.resolve(), { once: true });
						entered.resolve();
						await aborted.promise;
					}
				})(),
		);

		try {
			await oracle.send('XADD', [
				streamQueueKey(key),
				'*',
				'payload',
				JSON.stringify({ jobId: crypto.randomUUID(), attempts: 0, name: 'lease', payload: {} }),
			]);
			const running = worker.processNext();

			await bounded(entered.promise);
			connection(worker).close();
			await bounded(aborted.promise);
			expect(await bounded(running)).toBe(true);
			expect(worker.connectionMetrics()).toEqual({ outages: 1, unavailable: true });
			expect(await oracle.send('XLEN', [streamQueueKey(key)])).toBe(1);
			await bounded(worker.run());
			expect(attempts).toBe(2);
			expect(worker.connectionMetrics()).toEqual({ outages: 1, unavailable: false });
		} finally {
			worker.close();
			await oracle.del(streamQueueKey(key));
			oracle.close();
		}
	});
});

test('a reservation reply after stop admits no handler or mutation', async () => {
	await withQueuePersistence(async ({ services }) => {
		const poll = deferred<(reply: string) => void>();

		const server = startScriptedRedis((command, respond) => {
			if (command[0] === 'EVAL') {
				poll.resolve(respond);

				return undefined;
			}

			return '+OK\r\n';
		});

		const registry = new JobRegistry();

		let constructed = 0;

		registry.register('late', () => {
			constructed++;
			throw new Error('Stopped reservation constructed a handler');
		});
		const worker = new RedisStreamsWorker(server.url, services, registry, 0, ['late']);

		const running = worker.run();

		void running.catch(() => {});
		try {
			const respond = await bounded(poll.promise);

			worker.requestStop();
			respond(reserved('late', '1-0'));
			await bounded(running);
			expect(constructed).toBe(0);
			expect(worker.isRunning()).toBe(false);
			expect(server.commands.filter((command) => command[0] === 'EVAL')).toHaveLength(1);
		} finally {
			worker.close();
			await running.catch(() => {});
			server.stop();
		}
	});
});

for (const boundary of ['poll', 'deadline'] as const) {
	test(`a sibling failure fences a delayed ${boundary} reply and joins admitted work`, async () => {
		await withQueuePersistence(async (persistence) => {
			const stalled = deferred<(reply: string) => void>();

			const entered = deferred();

			const aborted = deferred();

			const recording = deferred();

			const failure = deferred();

			void failure.promise.catch(() => {});
			const marker = new Error('Terminal persistence failed');

			const seconds = Math.floor(Date.now() / 1000);

			const timeReply = response([String(seconds), '0']);

			let polls = 0;

			let times = 0;

			let constructed = 0;

			let joined = false;

			const server = startScriptedRedis((command, respond) => {
				if (command[0] === 'TIME') {
					if (++times === 2) {
						stalled.resolve(respond);

						return undefined;
					}

					return timeReply;
				}

				if (command[0] === 'EVAL' && command[2] === '3' && command[10] === 'renew') {
					return ':1\r\n';
				}

				if (command[0] === 'EVAL' && command[2] === '2') {
					polls++;

					// Queue the terminal fence before stalling this connection's third poll.
					if (polls === 1) {
						return reserved('expired', '1-0', { deadlineAtMs: 1 });
					}

					if (polls === 2) {
						return reserved('sentinel', '2-0');
					}

					if (boundary === 'poll') {
						stalled.resolve(respond);

						return undefined;
					}

					return reserved('late', '3-0', { deadlineAtMs: seconds * 1000 + 60000 });
				}

				return '+OK\r\n';
			});

			const registry = new JobRegistry();

			registry.register('sentinel', () => {
				constructed++;

				return new (class extends Job {
					async handle(_payload: object, context?: JobContext) {
						if (!context) {
							throw new Error('Missing admitted context');
						}

						entered.resolve();
						await new Promise<void>((resolve) => {
							context.signal.addEventListener(
								'abort',
								() => {
									aborted.resolve();
									resolve();
								},
								{ once: true },
							);
						});
						joined = true;
					}
				})();
			});
			registry.register('late', () => {
				constructed++;
				throw new Error('Fenced reservation constructed a handler');
			});
			const worker = new RedisStreamsWorker(
				server.url,
				overrideQueueRecorder(persistence, {
					async recordFailure() {
						recording.resolve();
						await failure.promise;
					},
				}),
				registry,
				0,
				['race'],
				{ maxAttempts: 1, backoffMs: 0 },
				60000,
				3,
			);

			const outcome = worker.run().then(
				() => ({ error: undefined }),
				(error: unknown) => ({ error }),
			);

			try {
				const [respond] = await bounded(
					Promise.all([stalled.promise, entered.promise, recording.promise]),
				);

				failure.reject(marker);
				await bounded(aborted.promise);
				expect(worker.isRunning()).toBe(true);
				respond(boundary === 'poll' ? reserved('late', '3-0', { attempts: -1 }) : timeReply);
				expect((await bounded(outcome)).error).toBe(marker);
				expect(joined).toBe(true);
				expect(constructed).toBe(1);
				expect(polls).toBe(3);
				expect(worker.isRunning()).toBe(false);
				expect(
					server.commands
						.filter((command) => command[0] === 'EVAL' && command[2] === '3')
						.map((command) => [command[7], command[10]]),
				).toEqual([['1-0', 'renew']]);
			} finally {
				failure.reject(marker);
				worker.close();
				await outcome;
				server.stop();
			}
		});
	});
}

test('graceful join retains a terminal ack failure', async () => {
	await withQueuePersistence(async ({ services }) => {
		const secondPoll = deferred<(reply: string) => void>();

		const entered = deferred();

		const release = deferred();

		let polls = 0;

		let joined = false;

		const server = startScriptedRedis((command, respond) => {
			if (command[0] === 'PING') {
				return '+PONG\r\n';
			}

			if (command[0] === 'EVAL') {
				if (command[2] === '3') {
					return '-ERR terminal ack failed\r\n';
				}

				if (++polls === 1) {
					return reserved('join', '1-0');
				}

				secondPoll.resolve(respond);

				return undefined;
			}

			return '+OK\r\n';
		});

		const registry = new JobRegistry();

		registry.register(
			'join',
			() =>
				new (class extends Job {
					async handle() {
						entered.resolve();
						await release.promise;
						joined = true;
					}
				})(),
		);
		const worker = new RedisStreamsWorker(
			server.url,
			services,
			registry,
			0,
			['join'],
			{ maxAttempts: 1, backoffMs: 0 },
			60000,
			2,
		);

		const outcome = worker.run().then(
			() => ({ error: undefined }),
			(error: unknown) => ({ error }),
		);

		try {
			const [respond] = await bounded(Promise.all([secondPoll.promise, entered.promise]));

			worker.requestStop();
			respond(response(['0', '0-0']));
			// Two peer round trips let the earlier poll's promise chain reach its drain barrier.
			await bounded(connection(worker).send('PING', []));
			await bounded(connection(worker).send('PING', []));
			expect(worker.isRunning()).toBe(true);
			expect(joined).toBe(false);
			release.resolve();
			const result = await bounded(outcome);

			expect(String(result.error)).toContain('terminal ack failed');
			expect(joined).toBe(true);
			expect(worker.isRunning()).toBe(false);
			expect(polls).toBe(2);
		} finally {
			release.resolve();
			worker.close();
			await outcome;
			server.stop();
		}
	});
});

test('stop retains pending work after native connection closure', async () => {
	await withQueuePersistence(async ({ services }) => {
		const key = `stopped-connection-${crypto.randomUUID()}`;

		const oracle = new RedisClient(url);

		const registry = new JobRegistry();

		const worker = new RedisStreamsWorker(
			url,
			services,
			registry,
			0,
			[key],
			{ maxAttempts: 1, backoffMs: 0 },
			60000,
			1,
		);

		const original = connection(worker);

		let effects = 0;

		let running: Promise<void> | undefined;

		registry.register(
			'stop',
			() =>
				new (class extends Job {
					async handle() {
						effects++;
						worker.requestStop();
						original.close();
					}
				})(),
		);
		try {
			await oracle.send('XADD', [
				streamQueueKey(key),
				'*',
				'payload',
				JSON.stringify({ jobId: crypto.randomUUID(), name: 'stop', payload: {}, attempts: 0 }),
			]);
			running = worker.run();
			await bounded(running);
			expect(effects).toBe(1);
			expect(connection(worker)).toBe(original);
			expect(worker.isRunning()).toBe(false);
			expect(Number(await oracle.send('XLEN', [streamQueueKey(key)]))).toBe(1);
			const pending = await oracle.send('XPENDING', [streamQueueKey(key), STREAM_GROUP]);

			expect(Number(pending[0])).toBe(1);
			expect(await services.listRecent()).toEqual([]);
		} finally {
			worker.close();
			await running?.catch(() => {});
			await oracle.del(streamQueueKey(key));
			oracle.close();
		}
	});
});

test('terminal recording waits for an in-flight heartbeat and checks ownership afresh after its reply', async () => {
	await withQueuePersistence(async (persistence) => {
		const heartbeat = deferred<(reply: string) => void>();

		const terminalAttempt = deferred();

		const updates: string[] = [];

		const server = startScriptedRedis((command, respond) => {
			if (command[0] !== 'EVAL') {
				return '+OK\r\n';
			}

			if (command[2] === '2') {
				return reserved('failing', '1-0');
			}

			updates.push(command[10] ?? '');

			if (updates.length === 1) {
				heartbeat.resolve(respond);

				return undefined;
			}

			// A successful heartbeat reply was delayed until after expiry.
			return ':0\r\n';
		});

		const registry = new JobRegistry();

		registry.register(
			'failing',
			() =>
				new (class extends Job {
					override readonly maxAttempts = 1;
					async handle() {
						await heartbeat.promise;
						throw new Error('terminal failure');
					}
				})(),
		);

		let writes = 0;

		const services = overrideQueueRecorder(persistence, {
			async recordFailure() {
				writes++;
			},
		});

		const worker = new RedisStreamsWorker(
			server.url,
			{
				...services,
				// The failed attempt leaves here and reaches the fence before the next turn.
				runAttempt: (...args: Parameters<typeof services.runAttempt>) =>
					services.runAttempt(...args).finally(() => terminalAttempt.resolve()),
			},
			registry,
			0,
			['serial'],
			undefined,
			200,
		);

		const send = spyOn(connection(worker), 'send');

		try {
			const run = worker.processNext();

			const respond = await bounded(heartbeat.promise);

			await bounded(terminalAttempt.promise);
			await new Promise(setImmediate);
			// Inspect send calls here: Bun can buffer a command behind the first reply.
			expect(
				send.mock.calls.filter(([name, args]) => name === 'EVAL' && args[9] === 'renew'),
			).toHaveLength(1);
			expect(updates).toEqual(['renew']);
			expect(writes).toBe(0);
			respond(':1\r\n');
			expect(await bounded(run)).toBe(true);
			expect(updates).toEqual(['renew', 'renew']);
			expect(writes).toBe(0);
		} finally {
			send.mockRestore();
			worker.close();
			server.stop();
		}
	});
});

test('a worker connects again when a reply does not arrive within the command timeout', async () => {
	await withQueuePersistence(async ({ services }) => {
		let polls = 0;

		const server = startScriptedRedis((command) => {
			if (command[0] !== 'EVAL') {
				return '+OK\r\n';
			}

			// The first poll is never answered.
			if (++polls === 1) {
				return undefined;
			}

			worker.requestStop();

			return response(['0', '0-0', '0-0', '0-0']);
		});

		const worker = createQueueWorker(server.url, services, new JobRegistry(), {
			runtime: {
				queueKeys: ['silent-high', 'silent', 'silent-low'],
				visibilityMs: 30_000,
				commandTimeoutMs: 100,
			},
		});

		const warnings: string[] = [];

		let running: Promise<void> | undefined;

		try {
			running = runWithLogger(
				{
					debug() {},
					info() {},
					error() {},
					warn(message) {
						warnings.push(message);
					},
				},
				() => worker.run(),
			);
			await bounded(running);
			expect(server.connections.opened).toBe(2);
			expect(warnings).toEqual(['Queue Redis connection lost', 'Queue Redis connection recovered']);
		} finally {
			worker.close();
			await running?.catch(() => {});
			server.stop();
		}
	});
});

test('a job that keeps the event loop busy past the command timeout costs no connection', async () => {
	await withQueuePersistence(async ({ services }) => {
		const key = `queue-busy-loop-${crypto.randomUUID()}`;

		const registry = new JobRegistry();

		const oracle = new RedisClient(url);

		const worker = new RedisStreamsWorker(
			url,
			services,
			registry,
			0,
			[key],
			undefined,
			60_000,
			2,
			200,
		);

		const sibling = deferred();

		const busy = deferred();

		const runs: string[] = [];

		let siblingAborted: boolean | undefined;

		registry.register(
			'sibling',
			() =>
				new (class extends Job {
					async handle(_payload: object, context?: JobContext) {
						runs.push('sibling');
						sibling.resolve();
						await busy.promise;
						siblingAborted = context?.signal.aborted;
					}
				})(),
		);
		registry.register(
			'busy',
			() =>
				new (class extends Job {
					async handle() {
						runs.push('busy');
						await sibling.promise;
						// Its reply arrives while the loop cannot read it.
						const reply = connection(worker).send('PING', []);

						Bun.sleepSync(500);
						await reply;
						busy.resolve();
						worker.requestStop();
					}
				})(),
		);

		try {
			for (const name of ['sibling', 'busy']) {
				await oracle.send('XADD', [
					streamQueueKey(key),
					'*',
					'payload',
					JSON.stringify({ jobId: crypto.randomUUID(), attempts: 0, name, payload: {} }),
				]);
			}

			await bounded(worker.run());
			expect(runs).toEqual(['sibling', 'busy']);
			expect(siblingAborted).toBe(false);
			expect(worker.connectionMetrics()).toEqual({ outages: 0, unavailable: false });
			expect(Number(await oracle.send('XLEN', [streamQueueKey(key)]))).toBe(0);
		} finally {
			busy.resolve();
			sibling.resolve();
			worker.close();
			await oracle.del(streamQueueKey(key));
			oracle.close();
		}
	});
});
