import { afterEach, describe, expect, test } from 'bun:test';

import { RedisClient } from 'bun';

import { readRedisQueueSnapshot } from '#core/queue/queueMetrics';
import { queueKeyForPriority, streamQueueKey } from '#core/queue/redisQueueKeys';

import { resolveQueueRuntimeConfig } from '../../src/core/queue/queueConfig';
import { isScriptCommand } from '../helpers/redisScripts';
import { restoreEnvVar } from '../helpers/restoreEnv';
import { type ScriptedRedisServer, startScriptedRedis } from '../helpers/scriptedRedisServer';

const redisUrl = process.env.REDIS_URL ?? 'redis://localhost:6379';

let scripted: ScriptedRedisServer | undefined;

afterEach(() => {
	scripted?.stop();
	scripted = undefined;
});

function bulk(value: string): string {
	return `$${value.length}\r\n${value}\r\n`;
}

function evalReply(values: readonly string[]): string {
	return `*${values.length}\r\n${values.map(bulk).join('')}`;
}

function serveEval(reply: string): string {
	scripted = startScriptedRedis((command) => (isScriptCommand(command[0]) ? reply : '+OK\r\n'));

	return scripted.url;
}

const readServed = (reply: string) =>
	readRedisQueueSnapshot({
		redisUrl: serveEval(reply),
		queueKeys: ['served:high', 'served:default', 'served:low'],
	});

describe('readRedisQueueSnapshot priority keys', () => {
	test('reads shared stream depth from Redis per priority', async () => {
		const previous = process.env.APP_KEY_PREFIX;

		process.env.APP_KEY_PREFIX = `queue-metrics-${crypto.randomUUID()}`;
		const client = new RedisClient(redisUrl);

		const { queueKeys } = resolveQueueRuntimeConfig(process.env);

		const high = streamQueueKey(queueKeyForPriority('high', queueKeys));

		const low = streamQueueKey(queueKeyForPriority('low', queueKeys));

		try {
			await client.send('XADD', [high, '*', 'payload', 'a']);
			await client.send('XADD', [high, '*', 'payload', 'b']);
			await client.send('XADD', [low, '*', 'payload', 'c']);

			const { priorities } = await readRedisQueueSnapshot({ redisUrl, queueKeys });

			expect(priorities.map((row) => row.unfinished)).toEqual([2, 0, 1]);
		} finally {
			await client.del(high, low);
			client.close();
			restoreEnvVar('APP_KEY_PREFIX', previous);
		}
	});

	test('uses app-owned priority keys instead of the ambient prefix', async () => {
		const prefix = `owned-metrics-${crypto.randomUUID()}`;

		const queueKeys = [
			`${prefix}:queue:high`,
			`${prefix}:queue:default`,
			`${prefix}:queue:low`,
		] as const;

		const client = new RedisClient(redisUrl);

		try {
			await client.send('XADD', [streamQueueKey(queueKeys[1]), '*', 'payload', 'private']);
			const { priorities } = await readRedisQueueSnapshot({ redisUrl, queueKeys });

			expect(priorities.map((row) => row.unfinished)).toEqual([0, 1, 0]);
			expect(priorities[1]?.ready).toBe(1);
		} finally {
			await client.del(streamQueueKey(queueKeys[1]));
			client.close();
		}
	});
});

describe('readRedisQueueSnapshot rejects malformed Redis replies', () => {
	test('a reply that is not a nine-field array', async () => {
		await expect(readServed('*1\r\n:1\r\n')).rejects.toThrow('Invalid queue metrics response.');
	});

	test('non-numeric or out-of-range counters', async () => {
		await expect(
			readServed(evalReply(['0', '0', 'NaN', '0', '0', '0', '0', '0', '0'])),
		).rejects.toThrow('Invalid queue metrics values.');
	});

	test('impossible lateness, capped flag or age values', async () => {
		await expect(
			readServed(evalReply(['0', '0', '0', '0', '0', '0', '0', '0', '-1'])),
		).rejects.toThrow('Invalid queue metrics values.');
		scripted?.stop();
		await expect(
			readServed(evalReply(['0', '0', '0', '2', '0', '0', '0', '0', '0'])),
		).rejects.toThrow('Invalid queue metrics values.');
		scripted?.stop();
		await expect(
			readServed(evalReply(['0', '0', '0', '0', '0', '0', '0', '-1', '0'])),
		).rejects.toThrow('Invalid queue metrics values.');
	});
});
