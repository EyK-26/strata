import { afterEach, beforeEach, describe, expect, jest, test } from 'bun:test';
import { setImmediate as yieldTurn } from 'node:timers/promises';

import RedisCacheStore from '#core/cache/redisCacheStore';
import { createRedisThrottleConsumer } from '#core/http/redisThrottleStore';
import { Job } from '#core/queue/index';
import { createJobLock } from '#core/queue/jobLock';
import { JobRegistry } from '#core/queue/jobRegistry';
import { RedisStreamsQueue } from '#core/queue/redisStreams';
import { RedisSchedulerLeaseStore } from '#core/scheduler/schedule';

import { type ScriptedRedisServer, startScriptedRedis } from '../helpers/scriptedRedisServer';

/**
 * The Redis command contract every store that owns its connection keeps (CLAUDE.md rule 9).
 * Keep the socket and the runner watchdog real. Only the command timers are driven by
 * the test, so scheduling the loopback server cannot exhaust a healthy call's deadline.
 */

class ContractJob extends Job {
	static override readonly jobName = 'redis.channel-contract';
	async handle() {}
}

const job = new ContractJob();

const registry = new JobRegistry();

registry.register(ContractJob.jobName, () => job);
registry.track(ContractJob.jobName, job);

const TIMEOUT_MS = 50;

type Store = { readonly op: () => Promise<unknown>; readonly close: () => void };

interface ChannelUser {
	readonly name: string;
	/** The first command of one operation; fault plans apply to it. */
	readonly head: string;
	/** The success reply to each command the operation sends. */
	readonly replies: Readonly<Record<string, string>>;
	readonly deadline: string | RegExp;
	readonly closed: string;
	open(url: string): Store;
}

const users: readonly ChannelUser[] = [
	{
		name: 'Redis cache store',
		head: 'EVAL_RO',
		replies: { EVAL_RO: '$18\r\n{"kind":"missing"}\r\n' },
		deadline: 'Redis cache command deadline exceeded.',
		closed: 'Redis cache store is closed.',
		open(url) {
			const store = new RedisCacheStore(url, 10_000, { commandTimeoutMs: TIMEOUT_MS });

			return { op: () => store.get('key'), close: () => store.close() };
		},
	},
	{
		name: 'scheduler lease store',
		head: 'EVAL',
		replies: { EVAL: ':0\r\n' },
		deadline: 'Scheduler store deadline exceeded.',
		closed: 'Scheduler lease store is closed.',
		open(url) {
			const store = new RedisSchedulerLeaseStore({
				redisUrl: url,
				namespace: 'contract',
				commandTimeoutMs: TIMEOUT_MS,
			});

			return {
				op: () => store.renew({ taskId: 'task', occurrenceId: '1', token: 'owner' }, 1000),
				close: () => store.close(),
			};
		},
	},
	{
		name: 'Redis Streams queue',
		head: 'XADD',
		replies: { XADD: '$3\r\n1-0\r\n' },
		deadline: /did not finish within 50 ms/,
		closed: 'Redis Streams queue is closed.',
		open(url) {
			const queue = new RedisStreamsQueue(url, registry, undefined, undefined, TIMEOUT_MS);

			return { op: () => queue.dispatch(job, {}), close: () => queue.close() };
		},
	},
	{
		name: 'Redis throttle consumer',
		head: 'EVAL',
		replies: { EVAL: ':1\r\n' },
		deadline: 'Throttle store deadline exceeded.',
		closed: 'Throttle consumer is disposed.',
		open(url) {
			const consume = createRedisThrottleConsumer({ redisUrl: url, commandTimeoutMs: TIMEOUT_MS });

			return { op: () => consume('key', 60), close: () => consume.dispose() };
		},
	},
	{
		name: 'job lock',
		head: 'EVAL',
		// Somebody else holds the lock: the operation is one command.
		replies: { EVAL: ':0\r\n' },
		deadline: 'Redis job lock command deadline exceeded.',
		closed: 'Job locks are closed.',
		open(url) {
			const locks = createJobLock({
				redisUrl: url,
				app: 'contract',
				commandTimeoutMs: TIMEOUT_MS,
			});

			return { op: () => locks.lock('key', 1000, async () => {}), close: () => locks.close() };
		},
	},
];

type Fault = 'stall' | 'error' | 'malformed' | 'hold';

const cleanup: (() => void)[] = [];

beforeEach(() => {
	jest.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
});

afterEach(() => {
	jest.useRealTimers();
	for (const release of cleanup.splice(0)) {
		release();
	}
});

/** A scripted server; each head command takes the next planned fault, then succeeds. */
function serve(user: ChannelUser) {
	const plan: Fault[] = [];

	const held: (() => void)[] = [];

	let heads = 0;

	const server: ScriptedRedisServer = startScriptedRedis((command, respond) => {
		const name = command[0]?.toUpperCase() ?? '';

		const reply = user.replies[name] ?? '-ERR unexpected command\r\n';

		if (name !== user.head) {
			return reply;
		}

		heads++;
		const fault = plan.shift();

		if (fault === 'stall') {
			return undefined;
		}

		if (fault === 'hold') {
			held.push(() => respond(reply));

			return undefined;
		}

		if (fault === 'error') {
			return '-ERR injected failure\r\n';
		}

		if (fault === 'malformed') {
			return '+PONG\r\n';
		}

		return reply;
	});

	const store = user.open(server.url);

	cleanup.push(() => {
		store.close();
		server.stop();
	});

	return {
		server,
		store,
		plan,
		heads: () => heads,
		release: () => {
			for (const respond of held.splice(0)) {
				respond();
			}
		},
	};
}

/** Bound socket waits independently of the controlled command timer and the runner watchdog. */
async function waitForPeer(observed: () => boolean, event: string) {
	const deadline = performance.now() + 2000;

	while (!observed()) {
		if (performance.now() >= deadline) {
			throw new Error(`Redis peer did not observe ${event}.`);
		}

		await yieldTurn();
	}
}

for (const user of users) {
	describe(`${user.name} Redis command contract`, () => {
		test('concurrent calls share one connection', async () => {
			const { server, store } = serve(user);

			await Promise.all([store.op(), store.op(), store.op()]);
			expect(server.connections.opened).toBe(1);
		});

		test('a missed deadline rejects with the store error and the connection is never reused', async () => {
			const { server, store, plan, heads } = serve(user);

			await store.op();
			plan.push('stall');
			const started = performance.now();

			let settled = false;

			const pending = store.op().finally(() => {
				settled = true;
			});

			const timedOut = expect(pending).rejects.toThrow(user.deadline);

			await waitForPeer(() => heads() >= 2, 'command 2');

			jest.advanceTimersByTime(TIMEOUT_MS - 1);
			await yieldTurn();
			expect(settled).toBe(false);
			expect(server.connections.closed).toBe(0);
			jest.advanceTimersByTime(1);
			await timedOut;
			expect(performance.now() - started).toBeLessThan(2000);
			await store.op();
			expect(server.connections.opened).toBe(2);
			await waitForPeer(() => server.connections.closed >= 1, 'socket close');
			// The call that missed its deadline is never sent again.
			expect(heads()).toBe(3);
		});

		for (const fault of ['error', 'malformed'] as const) {
			test(`a ${fault === 'error' ? 'Redis error' : 'malformed'} reply fails the call and retires its connection`, async () => {
				const { server, store, plan, heads } = serve(user);

				await store.op();
				plan.push(fault);
				await expect(store.op()).rejects.toThrow();
				await store.op();
				expect(server.connections.opened).toBe(2);
				await waitForPeer(() => server.connections.closed >= 1, 'socket close');
				expect(heads()).toBe(3);
			});
		}

		test('a dropped connection fails the call without replaying it; the next call reconnects', async () => {
			const { server, store, plan, heads } = serve(user);

			await store.op();
			plan.push('stall');
			const pending = store.op();

			await waitForPeer(() => heads() >= 2, 'command 2');

			server.disconnect();
			await expect(pending).rejects.toThrow();
			await store.op();
			expect(server.connections.opened).toBe(2);
			expect(heads()).toBe(3);
		});

		test('a failure retires the connection without cancelling another call on it', async () => {
			const { server, store, plan, heads, release } = serve(user);

			await store.op();
			plan.push('error', 'hold');
			const failing = store.op();

			const healthy = store.op();

			await expect(failing).rejects.toThrow();

			await waitForPeer(() => heads() >= 3, 'command 3');

			// The retired connection stays open for the call still on it.
			expect(server.connections.closed).toBe(0);
			release();
			await healthy;
			await waitForPeer(() => server.connections.closed >= 1, 'socket close');
			await store.op();
			expect(server.connections.opened).toBe(2);
		});

		test('closing rejects an in-flight call and later calls fail without connecting', async () => {
			const { server, store, plan, heads } = serve(user);

			await store.op();
			plan.push('stall');
			const pending = store.op();

			await waitForPeer(() => heads() >= 2, 'command 2');

			store.close();
			await expect(pending).rejects.toThrow(user.closed);
			await expect(store.op()).rejects.toThrow(user.closed);
			await waitForPeer(() => server.connections.closed >= 1, 'socket close');
			expect(server.connections.opened).toBe(1);
			expect(heads()).toBe(2);
		});
	});
}
