import { describe, expect, test } from 'bun:test';

import { RedisClient } from 'bun';

import { createCacheStore } from '#core/cache/createCacheStore';
import { createRedisThrottleConsumer } from '#core/http/redisThrottleStore';
import { readRedisQueueSnapshot } from '#core/queue/queueMetrics';
import { createRedisQueueQuarantine } from '#core/queue/queueQuarantine';
import { streamQueueKey } from '#core/queue/redisQueueKeys';
import {
	ensureStreamGroup,
	pollStreamPriorities,
	scheduleStreamRetry,
	streamRetryKey,
	updateStreamReservation,
} from '#core/queue/redisStreamsProtocol';
import { createRedisCommandChannel } from '#core/runtime/redisCommandChannel';
import { runScript } from '#core/runtime/redisScript';

import { startScriptedRedis } from '../helpers/scriptedRedisServer';

const redisUrl = process.env.REDIS_URL ?? '';

/** One operation per script Strata sends; each asserts what its script answered. */
type ScriptUser = {
	readonly name: string;
	open(url: string, key: string): { run(): Promise<void>; close(): Promise<void> | void };
};

async function reserved(client: RedisClient, key: string) {
	await ensureStreamGroup(client, key);
	await client.send('XADD', [streamQueueKey(key), '*', 'payload', 'job']);
	const { hit } = await pollStreamPriorities(client, [key], 'owner', ['0-0']);

	if (!hit) {
		throw new Error('Nothing reserved.');
	}

	return hit.reservation;
}

function withClient(url: string, key: string, run: (client: RedisClient) => Promise<void>) {
	const client = new RedisClient(url);

	return {
		run: () => run(client),
		async close() {
			await client.del(streamQueueKey(key), streamRetryKey(key));
			client.close();
		},
	};
}

const users: readonly ScriptUser[] = [
	{
		name: 'cache reads and writes',
		open(url, key) {
			const store = createCacheStore({
				driver: 'redis',
				redisUrl: url,
				ttlMs: 60_000,
				namespace: `${key}:`,
				workspaceScoped: false,
			});

			return {
				async run() {
					await store.set('item', 'stored', undefined, ['tag']);
					expect(await store.get<string>('item')).toBe('stored');
					expect(await store.getOrSetTagged('item', async () => 'loaded', ['tag'])).toBe('stored');
				},
				async close() {
					await store.clear();
					await store.close?.();
				},
			};
		},
	},
	{
		name: 'cache locks',
		open(url, key) {
			const store = createCacheStore({
				driver: 'redis',
				redisUrl: url,
				ttlMs: 60_000,
				namespace: `${key}:`,
			});

			return {
				async run() {
					expect(await store.lock('item', 5000, async () => 'done')).toEqual({
						acquired: true,
						value: 'done',
					});
				},
				close: () => store.close?.(),
			};
		},
	},
	{
		name: 'throttle reservations, refunds and counts',
		open(url, key) {
			const consume = createRedisThrottleConsumer({ redisUrl: url });

			const window = crypto.randomUUID();

			return {
				async run() {
					expect(
						await consume(`${key}:held`, 60, { kind: 'reserve', limit: 100, window }),
					).toBeString();
					expect(await consume(`${key}:held`, 60, { kind: 'refund', window, attempts: 1 })).toBe(0);
					expect(await consume(`${key}:count`, 60)).toBeGreaterThan(0);
				},
				async close() {
					const client = new RedisClient(url);

					await client.del(`${key}:held`, `${key}:count`);
					client.close();
					consume.dispose();
				},
			};
		},
	},
	{
		name: 'queue polls, retries and reservation updates',
		open(url, key) {
			return withClient(url, key, async (client) => {
				const retried = await reserved(client, key);

				await scheduleStreamRetry(
					client,
					key,
					retried,
					{ name: 'job', payload: {}, attempts: 1, jobId: 'job' },
					60_000,
				);
				expect(await updateStreamReservation(client, key, await reserved(client, key), 'ack')).toBe(
					true,
				);
			});
		},
	},
	{
		name: 'queue quarantine',
		open(url, key) {
			const quarantine = createRedisQueueQuarantine({ redisUrl: url, keys: [key, key, key] });

			return {
				run: async () => {
					expect(await quarantine.flush()).toBe(0);
				},
				close: () => quarantine.close(),
			};
		},
	},
	{
		name: 'queue metrics',
		open(url, key) {
			return {
				async run() {
					const snapshot = await readRedisQueueSnapshot({
						redisUrl: url,
						queueKeys: [key, `${key}2`, `${key}3`],
					});

					expect(snapshot.priorities).toHaveLength(3);
				},
				close: () => {},
			};
		},
	},
];

describe.skipIf(!redisUrl)('Redis scripts', () => {
	for (const user of users) {
		test(`${user.name} go on after the server has dropped its scripts`, async () => {
			const admin = new RedisClient(redisUrl);

			const opened = user.open(redisUrl, `scripts-${crypto.randomUUID()}`);

			try {
				await opened.run();
				await admin.send('SCRIPT', ['FLUSH']);
				await opened.run();
			} finally {
				await opened.close();
				admin.close();
			}
		});
	}

	test('a script the server does not hold is sent as text once, then by digest', async () => {
		const client = new RedisClient(redisUrl);

		const sent: string[] = [];

		const recording = {
			send: (command: string, args: string[]) => {
				sent.push(command);

				return client.send(command, args);
			},
		};

		// A script of its own, so no other test can have loaded it.
		const script = `return '${crypto.randomUUID()}'`;

		try {
			await runScript(recording, script, [], []);
			await runScript(recording, script, [], []);
			expect(sent).toEqual(['EVALSHA', 'EVAL', 'EVALSHA']);
		} finally {
			client.close();
		}
	});
});

test('any other failure of a script is not followed by a second attempt', async () => {
	const sent: string[] = [];

	const failure = new Error('ERR NOSCRIPT is only a fallback when the reply starts with it');

	await expect(
		runScript(
			{
				send: async (command) => {
					sent.push(command);
					throw failure;
				},
			},
			'return 1',
			[],
			[],
		),
	).rejects.toBe(failure);
	expect(sent).toEqual(['EVALSHA']);
});

test('a script reply that arrives after the time limit sends nothing more', async () => {
	let answer: (() => void) | undefined;

	const server = startScriptedRedis((command, respond) => {
		if (command[0] !== 'EVALSHA') {
			return '+OK\r\n';
		}

		answer = () => respond('-NOSCRIPT No matching script.\r\n');

		return undefined;
	});

	const client = new RedisClient(server.url);

	const channel = createRedisCommandChannel({
		redisUrl: server.url,
		client,
		timeoutMs: 20,
		deadlineError: () => new Error('deadline'),
		closedError: () => new Error('closed'),
	});

	let settled: Promise<unknown> | undefined;

	try {
		await client.connect();
		const late = channel.run((fenced) => {
			const work = runScript(fenced, 'return 1', [], []);

			settled = work.catch((error: unknown) => error);

			return work;
		});

		await expect(late).rejects.toThrow('deadline');
		answer?.();
		expect(await settled).toEqual(new Error('deadline'));
		expect(server.commands.map((command) => command[0])).not.toContain('EVAL');
	} finally {
		channel.close();
		client.close();
		server.stop();
	}
});
