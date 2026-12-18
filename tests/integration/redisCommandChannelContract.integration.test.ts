import { afterEach, describe, expect, test } from 'bun:test';

import RedisCacheStore from '@getstrata/core/cache/redisCacheStore';
import { createRedisThrottleConsumer } from '@getstrata/core/http/redisThrottleStore';
import { Job } from '@getstrata/core/queue';
import { JobRegistry } from '@getstrata/core/queue/jobRegistry';
import { RedisStreamsQueue } from '@getstrata/core/queue/redisQueue';
import { RedisSchedulerLeaseStore } from '@getstrata/core/scheduler/schedule';

import { type ScriptedRedisServer, startScriptedRedis } from '../helpers/scriptedRedisServer';

/**
 * The Redis command contract every store that owns its connection keeps (CLAUDE.md rule 9).
 * The scripted server never answers a stalled command, so every deadline below waits on a
 * timer alone, never on a timer racing I/O.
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
		head: 'TIME',
		replies: {
			TIME: '*2\r\n$10\r\n1700000000\r\n$6\r\n000000\r\n',
			XADD: '$3\r\n1-0\r\n',
		},
		deadline: /did not finish within 50 ms/,
		closed: 'Redis Streams queue is closed.',
		open(url) {
			const queue = new RedisStreamsQueue(url, registry, undefined, undefined, TIMEOUT_MS);

			return { op: () => queue.enqueue(job, {}, { timeoutMs: 1000 }), close: () => queue.close() };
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
];

type Fault = 'stall' | 'error' | 'malformed' | 'hold';

const cleanup: (() => void)[] = [];

afterEach(() => {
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

/** Waits for the server to see a socket close; the close event follows the client's close. */
async function closedConnections(server: ScriptedRedisServer, count: number) {
	while (server.connections.closed < count) {
		await Bun.sleep(1);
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

			await expect(store.op()).rejects.toThrow(user.deadline);
			expect(performance.now() - started).toBeLessThan(2000);
			await store.op();
			expect(server.connections.opened).toBe(2);
			await closedConnections(server, 1);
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
				await closedConnections(server, 1);
				expect(heads()).toBe(3);
			});
		}

		test('a dropped connection fails the call without replaying it; the next call reconnects', async () => {
			const { server, store, plan, heads } = serve(user);

			await store.op();
			plan.push('stall');
			const pending = store.op();

			while (heads() < 2) {
				await Bun.sleep(1);
			}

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

			while (heads() < 3) {
				await Bun.sleep(1);
			}

			// The retired connection stays open for the call still on it.
			expect(server.connections.closed).toBe(0);
			release();
			await healthy;
			await closedConnections(server, 1);
			await store.op();
			expect(server.connections.opened).toBe(2);
		});

		test('closing rejects an in-flight call and later calls fail without connecting', async () => {
			const { server, store, plan, heads } = serve(user);

			await store.op();
			plan.push('stall');
			const pending = store.op();

			while (heads() < 2) {
				await Bun.sleep(1);
			}

			store.close();
			await expect(pending).rejects.toThrow(user.closed);
			await expect(store.op()).rejects.toThrow(user.closed);
			await closedConnections(server, 1);
			expect(server.connections.opened).toBe(1);
			expect(heads()).toBe(2);
		});
	});
}
