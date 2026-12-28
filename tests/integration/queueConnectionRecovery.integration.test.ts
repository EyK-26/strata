import { expect, spyOn, test } from 'bun:test';

import { runWithLogger } from '#core/logging/logger';
import { Job, type JobContext } from '#core/queue/index';
import { serializeQueueJobEnvelope } from '#core/queue/jobEnvelope';
import { JobRegistry } from '#core/queue/jobRegistry';
import { readRedisQueueSnapshot } from '#core/queue/queueMetrics';

const jobRegistry = new JobRegistry();

import { RedisClient } from 'bun';

import { createQueueWorker } from '#core/queue/queueFactory';
import { streamQueueKey } from '#core/queue/redisQueueKeys';
import { STREAM_GROUP } from '#core/queue/redisStreamsProtocol';
import { POLL_STREAM_PRIORITIES, UPDATE_STREAM } from '#core/queue/redisStreamsScripts';
import { RedisStreamsWorker } from '#core/queue/redisStreamsWorker';

import { bounded, deferred } from '../fixtures/applicationOwnershipSupport';
import { overrideQueueRecorder, withQueuePersistence } from '../helpers/queuePersistence';
import { isScriptCommand, runsScript } from '../helpers/redisScripts';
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
			const encoded = serializeQueueJobEnvelope({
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

								if (message === 'Queue Redis is unavailable') {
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
				expect(warnings).toEqual(['Queue Redis is unavailable', 'Queue Redis is available again']);
				expect(worker.connectionMetrics()).toEqual({ outages: 1, unavailable: false });
				expect(Number(await oracle.send('XLEN', [streamQueueKey(key)]))).toBe(0);
			} finally {
				worker.close();
				await oracle.del(streamQueueKey(key), `${streamQueueKey(key)}:invalid`);
				oracle.close();
			}
		});
	});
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
				serializeQueueJobEnvelope({
					jobId: crypto.randomUUID(),
					attempts: 0,
					name: 'flapping',
					payload: {},
				}),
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
			expect(warnings).toEqual(['Queue Redis is unavailable', 'Queue Redis is available again']);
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

test.each([
	'BUSY Redis is busy running a script.',
	'LOADING Redis is loading the dataset in memory',
	"MASTERDOWN Link with MASTER is down and replica-serve-stale-data is set to 'no'.",
	'MISCONF Redis is configured to save RDB snapshots, but cannot.',
	"OOM command not allowed when used memory > 'maxmemory'.",
	"READONLY You can't write against a read only replica.",
])('a worker that starts, and one that runs, waits out "%s"', async (refusal) => {
	await withQueuePersistence(async ({ services }) => {
		let refusing = 2;

		let answered = 0;

		const server = startScriptedRedis(() => {
			if (refusing > 0) {
				refusing--;

				return `-${refusal}\r\n`;
			}

			// The first answers are for the group; then the worker polls and meets the refusal again.
			if (++answered === 3) {
				refusing = 2;
			}

			if (answered === 8) {
				worker.requestStop();
			}

			return response(['0', '0-0']);
		});

		const worker = new RedisStreamsWorker(server.url, services, new JobRegistry(), 0, ['refusing']);

		const lines: unknown[] = [];

		try {
			await runWithLogger(
				{
					debug() {},
					info() {},
					error() {},
					warn(message, fields) {
						lines.push({ message, ...fields });
					},
				},
				() => bounded(worker.run()),
			);
			expect(worker.connectionMetrics()).toEqual({ outages: 2, unavailable: false });
			expect(lines).toEqual([
				{
					message: 'Queue Redis is unavailable',
					outages: 1,
					errorName: 'RedisError',
					codes: [`ERR_REDIS_${refusal.split(' ')[0]}`],
				},
				{ message: 'Queue Redis is available again', outages: 1 },
			]);
		} finally {
			worker.close();
			server.stop();
		}
	});
});

test('a rejected password ends the worker', async () => {
	await withQueuePersistence(async ({ services }) => {
		const rejected = new URL(url);

		rejected.password = crypto.randomUUID();
		const worker = new RedisStreamsWorker(rejected.href, services, jobRegistry, 0, ['rejected']);

		try {
			await expect(bounded(worker.run())).rejects.toMatchObject({
				code: 'ERR_REDIS_AUTHENTICATION_FAILED',
			});
			expect(worker.connectionMetrics()).toEqual({ outages: 0, unavailable: false });
		} finally {
			worker.close();
		}
	});
});

test('Streams non-connection failures remain fatal', async () => {
	await withQueuePersistence(async ({ services }) => {
		const key = `queue-poll-refused-${crypto.randomUUID()}`;

		const user = key;

		const password = crypto.randomUUID();

		const oracle = new RedisClient(url);

		// Redis refuses the poll itself, on a connection that stays open.
		await oracle.send('ACL', [
			'SETUSER',
			user,
			'on',
			`>${password}`,
			'~*',
			'+@all',
			'-eval',
			'-evalsha',
		]);

		const limited = new URL(url);

		limited.username = user;
		limited.password = password;
		const worker = new RedisStreamsWorker(limited.href, services, jobRegistry, 0, [key]);

		try {
			await oracle.send('XADD', [
				streamQueueKey(key),
				'*',
				'payload',
				serializeQueueJobEnvelope({ name: 'refused', payload: {}, attempts: 0, jobId: 'refused' }),
			]);
			await expect(worker.run()).rejects.toThrow('NOPERM');
			expect(worker.isRunning()).toBe(false);
			expect(worker.connectionMetrics()).toEqual({ outages: 0, unavailable: false });
			expect(Number(await oracle.send('XLEN', [streamQueueKey(key)]))).toBe(1);
		} finally {
			worker.close();
			await oracle.send('ACL', ['DELUSER', user]);
			await oracle.del(streamQueueKey(key));
			oracle.close();
		}
	});
});

function response(values: readonly string[]): string {
	return (
		`*${values.length}\r\n` +
		values.map((value) => `$${Buffer.byteLength(value)}\r\n${value}\r\n`).join('')
	);
}

/** The action and entry of a reservation update, or null for any other command. */
function reservationUpdate(command: readonly string[]) {
	const [, , , , , , id = '', , , action = ''] = command;

	return runsScript(command, UPDATE_STREAM) ? { id, action } : null;
}

const isPoll = (command: readonly string[]) => runsScript(command, POLL_STREAM_PRIORITIES);

function reserved(name: string, id: string, deliveries = 1): string {
	return response([
		'1',
		'1',
		id,
		serializeQueueJobEnvelope({
			jobId: crypto.randomUUID(),
			name,
			payload: {},
			attempts: 0,
		}),
		String(deliveries),
		'0-0',
	]);
}

test('a failed terminal write at the delivery limit still cannot quarantine a lost lease', async () => {
	await withQueuePersistence(async (persistence) => {
		const server = startScriptedRedis((command) => {
			const update = reservationUpdate(command);

			if (update) {
				return update.action === 'renew' ? ':1\r\n' : ':0\r\n';
			}

			return isPoll(command) ? reserved('failing', '1-0', 5) : '+OK\r\n';
		});

		const registry = new JobRegistry();

		registry.register(
			'failing',
			() =>
				new (class extends Job {
					override readonly maxAttempts = 1;
					async handle() {
						throw new Error('terminal failure');
					}
				})(),
		);
		const worker = new RedisStreamsWorker(
			server.url,
			overrideQueueRecorder(persistence, {
				async recordFailure() {
					throw new Error('Terminal persistence unavailable');
				},
			}),
			registry,
			0,
			['lost-lease'],
		);

		try {
			expect(await worker.processNext()).toBe(true);
			expect(
				server.commands.flatMap((command) => reservationUpdate(command)?.action ?? []),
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
				serializeQueueJobEnvelope({
					jobId: crypto.randomUUID(),
					attempts: 0,
					name: 'lease',
					payload: {},
				}),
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

test('a reservation reply after stop starts no job and does not count as its attempt', async () => {
	await withQueuePersistence(async ({ services }) => {
		const poll = deferred<(reply: string) => void>();

		const server = startScriptedRedis((command, respond) => {
			if (reservationUpdate(command)) {
				return ':1\r\n';
			}

			if (isPoll(command)) {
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
			expect(server.commands.flatMap((command) => reservationUpdate(command) ?? [])).toEqual([
				{ id: '1-0', action: 'return' },
			]);
		} finally {
			worker.close();
			await running.catch(() => {});
			server.stop();
		}
	});
});

test('a job that reaches a worker after its stop goes to another worker at once', async () => {
	await withQueuePersistence(async ({ services }) => {
		const key = `queue-stopped-${crypto.randomUUID()}`;

		const registry = new JobRegistry();

		const attempts: (number | undefined)[] = [];

		registry.register(
			'returned',
			() =>
				new (class extends Job {
					async handle(_payload: object, context?: JobContext) {
						attempts.push(context?.attempt);
					}
				})(),
		);
		const oracle = new RedisClient(url);

		// The lease outlasts the test: a job that waits for its end is never taken.
		const [stopped, other] = [1, 2].map(
			() => new RedisStreamsWorker(url, services, registry, 0, [key], undefined, 60_000),
		) as [RedisStreamsWorker, RedisStreamsWorker];

		const send = RedisClient.prototype.send;

		const spy = spyOn(RedisClient.prototype, 'send').mockImplementation(function (
			this: RedisClient,
			command: string,
			args: string[],
		) {
			const reply = send.call(this, command, args);

			if (isPoll([command, ...args]) && args.includes(streamQueueKey(key))) {
				stopped.requestStop();
			}

			return reply as ReturnType<typeof send>;
		});

		try {
			await oracle.send('XADD', [
				streamQueueKey(key),
				'*',
				'payload',
				serializeQueueJobEnvelope({
					jobId: crypto.randomUUID(),
					name: 'returned',
					payload: {},
					attempts: 0,
				}),
			]);
			await bounded(stopped.run());
			expect(attempts).toEqual([]);
			expect(await bounded(other.processNext())).toBe(true);
			expect(attempts).toEqual([1]);
			expect(Number(await oracle.send('XLEN', [streamQueueKey(key)]))).toBe(0);
		} finally {
			spy.mockRestore();
			stopped.close();
			other.close();
			await oracle.del(streamQueueKey(key));
			oracle.close();
		}
	});
});

test.each([
	['takes the job back', ':1\r\n'],
	['refuses it', '-ERR refused\r\n'],
])(
	'a job that waits to start when its lease is lost is given back once, and Redis %s',
	async (_name, reply) => {
		await withQueuePersistence(async ({ services }) => {
			const server = startScriptedRedis((command) => {
				const update = reservationUpdate(command);

				if (update) {
					return update.action === 'renew' ? '-ERR renewal refused\r\n' : reply;
				}

				return isPoll(command) ? reserved('waiting', '1-0') : '+OK\r\n';
			});

			const worker = new RedisStreamsWorker(
				server.url,
				{
					...services,
					runAttempt: (_envelope, { signal }) =>
						new Promise((_, reject) => {
							signal.addEventListener('abort', () => reject(signal.reason), { once: true });
						}),
				},
				new JobRegistry(),
				0,
				['waiting'],
				undefined,
				300,
			);

			try {
				expect(await bounded(worker.processNext())).toBe(true);
				expect(server.commands.flatMap((command) => reservationUpdate(command) ?? [])).toEqual([
					{ id: '1-0', action: 'renew' },
					{ id: '1-0', action: 'uncount' },
				]);
			} finally {
				worker.close();
				server.stop();
			}
		});
	},
);

test('a sibling failure fences a delayed poll reply and joins admitted work', async () => {
	await withQueuePersistence(async ({ services }) => {
		const acknowledged = deferred<(reply: string) => void>();

		const stalled = deferred<(reply: string) => void>();

		const entered = deferred();

		const aborted = deferred();

		const constructed: string[] = [];

		let polls = 0;

		let refusing = false;

		let joined = false;

		const server = startScriptedRedis((command, respond) => {
			const update = reservationUpdate(command);

			if (update?.action === 'return') {
				return ':1\r\n';
			}

			if (update) {
				refusing = true;
				acknowledged.resolve(respond);

				return undefined;
			}

			if (!isPoll(command)) {
				return '+OK\r\n';
			}

			polls++;

			if (polls <= 2) {
				return reserved(polls === 1 ? 'first' : 'sentinel', `${polls}-0`);
			}

			// Replies keep the order of their commands: the poll after the acknowledgement waits.
			if (refusing) {
				stalled.resolve(respond);

				return undefined;
			}

			return response(['0', '0-0']);
		});

		const registry = new JobRegistry();

		registry.register('first', () => {
			constructed.push('first');

			return new (class extends Job {
				async handle() {
					await entered.promise;
				}
			})();
		});
		registry.register('sentinel', () => {
			constructed.push('sentinel');

			return new (class extends Job {
				async handle(_payload: object, context?: JobContext) {
					context?.signal.addEventListener('abort', () => aborted.resolve(), { once: true });
					entered.resolve();
					await aborted.promise;
					joined = true;
				}
			})();
		});
		registry.register('late', () => {
			constructed.push('late');
			throw new Error('Fenced reservation constructed a handler');
		});
		const worker = new RedisStreamsWorker(
			server.url,
			services,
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
			const [refuse, respond] = await bounded(Promise.all([acknowledged.promise, stalled.promise]));

			refuse('-ERR terminal ack failed\r\n');
			await bounded(aborted.promise);
			expect(worker.isRunning()).toBe(true);
			respond(reserved('late', '3-0'));
			expect(String((await bounded(outcome)).error)).toContain('terminal ack failed');
			expect(joined).toBe(true);
			expect(constructed).toEqual(['first', 'sentinel']);
			expect(worker.isRunning()).toBe(false);
			expect(server.commands.flatMap((command) => reservationUpdate(command) ?? [])).toEqual([
				{ id: '1-0', action: 'ack' },
				{ id: '3-0', action: 'return' },
			]);
		} finally {
			worker.close();
			await outcome;
			server.stop();
		}
	});
});

test('concurrent settlement failures are all reported and every attempt is joined', async () => {
	await withQueuePersistence(async ({ services }) => {
		const bothSettling = deferred();

		const bothEntered = deferred();

		const replies: Array<(reply: string) => void> = [];

		let polls = 0;

		let entered = 0;

		const server = startScriptedRedis((command, respond) => {
			if (reservationUpdate(command)) {
				if (replies.push(respond) === 2) {
					bothSettling.resolve();
				}

				return undefined;
			}

			return isPoll(command) ? reserved('settling', `${++polls}-0`) : '+OK\r\n';
		});

		const registry = new JobRegistry();

		registry.register(
			'settling',
			() =>
				new (class extends Job {
					async handle() {
						if (++entered === 2) {
							bothEntered.resolve();
						}

						await bothEntered.promise;
					}
				})(),
		);
		const worker = new RedisStreamsWorker(
			server.url,
			services,
			registry,
			0,
			['settling'],
			{ maxAttempts: 1, backoffMs: 0 },
			60000,
			2,
		);

		const outcome = worker.run().then(
			() => ({ error: undefined }),
			(error: unknown) => ({ error }),
		);

		try {
			await bounded(bothSettling.promise);
			expect(worker.isRunning()).toBe(true);
			replies[0]?.('-ERR ack 1 failed\r\n');
			replies[1]?.('-ERR ack 2 failed\r\n');
			const { error } = await bounded(outcome);

			expect(error).toBeInstanceOf(AggregateError);
			expect((error as AggregateError).errors.map(String).sort()).toEqual([
				expect.stringContaining('ack 1 failed'),
				expect.stringContaining('ack 2 failed'),
			]);
			expect(polls).toBe(2);
			expect(worker.isRunning()).toBe(false);
		} finally {
			worker.close();
			await outcome;
			server.stop();
		}
	});
});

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

			if (reservationUpdate(command)) {
				return '-ERR terminal ack failed\r\n';
			}

			if (isPoll(command)) {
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
				serializeQueueJobEnvelope({
					jobId: crypto.randomUUID(),
					name: 'stop',
					payload: {},
					attempts: 0,
				}),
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
			const update = reservationUpdate(command);

			if (!update) {
				return isPoll(command) ? reserved('failing', '1-0') : '+OK\r\n';
			}

			updates.push(update.action);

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
				send.mock.calls.filter(([name, args]) => isScriptCommand(name) && args[8] === 'renew'),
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
			if (!isPoll(command)) {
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
			expect(warnings).toEqual(['Queue Redis is unavailable', 'Queue Redis is available again']);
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
					serializeQueueJobEnvelope({ jobId: crypto.randomUUID(), attempts: 0, name, payload: {} }),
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
