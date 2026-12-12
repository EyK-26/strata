import { describe, expect, test } from 'bun:test';

import { openEnvironmentQuarantine } from '@getstrata/cli/queueQuarantine';
import {
	createRedisQueueQuarantine,
	type QueueQuarantine,
} from '@getstrata/core/queue/queueQuarantine';
import { streamDeadLetterKey } from '@getstrata/core/queue/redisQueue';
import { RedisClient } from 'bun';

const redisUrl = process.env.REDIS_URL?.trim() ?? '';

type Keys = readonly [string, string, string];

async function withQuarantine(
	run: (redis: RedisClient, keys: Keys, quarantine: QueueQuarantine) => Promise<void>,
): Promise<void> {
	const base = `strata:test:quarantine:${crypto.randomUUID()}`;

	const keys: Keys = [`${base}:high`, `${base}:default`, `${base}:low`];

	const redis = new RedisClient(redisUrl);

	const quarantine = createRedisQueueQuarantine({ redisUrl, keys });

	try {
		await run(redis, keys, quarantine);
	} finally {
		quarantine.close();
		await redis.del(...keys.map(streamDeadLetterKey));
		redis.close();
	}
}

describe('queue quarantine options', () => {
	test('requires a Redis URL', () => {
		expect(() => createRedisQueueQuarantine({ redisUrl: ' ' })).toThrow(
			'Queue quarantine requires a Redis URL.',
		);
	});
});

describe.skipIf(!redisUrl)('stream queue quarantine', () => {
	test('the CLI reads only the prefix supplied with its Redis URL', async () => {
		const prefix = `strata:test:quarantine:${crypto.randomUUID()}`;

		const key = streamDeadLetterKey(`${prefix}:queue:default`);

		const redis = new RedisClient(redisUrl);

		const quarantine = openEnvironmentQuarantine({ REDIS_URL: redisUrl, APP_KEY_PREFIX: prefix });

		try {
			await redis.send('XADD', [key, '*', 'payload', prefix, 'reason', 'QUEUE_CONTROL_INVALID']);
			const messages = await quarantine.list();

			expect(messages.map((message) => message.payload)).toEqual([prefix]);
		} finally {
			quarantine.close();
			await redis.del(key);
			redis.close();
		}
	});

	test('reads the payload, reason and time of a quarantined entry', async () => {
		await withQuarantine(async (redis, keys, quarantine) => {
			await redis.send('XADD', [
				streamDeadLetterKey(keys[1]),
				'1764590400001-0',
				'sourceId',
				'2-0',
				'payload',
				'{"name":"report"}',
				'reason',
				'QUEUE_CONTROL_INVALID',
			]);

			expect(await quarantine.list()).toEqual([
				{
					id: 'default:1764590400001-0',
					priority: 'default',
					reason: 'QUEUE_CONTROL_INVALID',
					quarantinedAt: new Date(1764590400001),
					payload: '{"name":"report"}',
				},
			]);
		});
	});

	test('lists malformed entries with an unknown reason and an empty missing payload', async () => {
		await withQuarantine(async (redis, keys, quarantine) => {
			await redis.send('XADD', [streamDeadLetterKey(keys[2]), '5-0', 'reason', 'SOMETHING_ELSE']);

			expect(await quarantine.list()).toEqual([
				{
					id: 'low:5-0',
					priority: 'low',
					reason: null,
					quarantinedAt: new Date(5),
					payload: '',
				},
			]);
		});
	});

	test('lists the newest messages of each priority up to the limit', async () => {
		await withQuarantine(async (redis, keys, quarantine) => {
			await redis.send('XADD', [streamDeadLetterKey(keys[2]), '1-0', 'payload', 'old']);
			await redis.send('XADD', [streamDeadLetterKey(keys[2]), '2-0', 'payload', 'new']);
			await redis.send('XADD', [streamDeadLetterKey(keys[0]), '1-0', 'payload', 'urgent']);

			expect((await quarantine.list(1)).map(({ payload }) => payload)).toEqual(['urgent', 'new']);

			for (const limit of [0, 1001, 1.5, Number.NaN]) {
				await expect(quarantine.list(limit)).rejects.toThrow(
					'Quarantine listing limit must be between 1 and 1000.',
				);
			}
		});
	});

	test('forgets one entry atomically, once, and rejects invalid ids', async () => {
		await withQuarantine(async (redis, keys, quarantine) => {
			const key = streamDeadLetterKey(keys[0]);

			await redis.send('XADD', [key, '7-0', 'payload', 'a']);
			await redis.send('XADD', [key, '8-0', 'payload', 'b']);

			const deleted = await Promise.all([
				quarantine.forget('high:7-0'),
				quarantine.forget('high:7-0'),
			]);

			expect(deleted.filter(Boolean)).toHaveLength(1);
			expect(await quarantine.forget('high:7-0')).toBe(false);

			for (const id of [
				'',
				'no-separator',
				':8-0',
				'urgent:8-0',
				'high:not-an-entry',
				'default:8-0',
				'high:8',
			]) {
				expect(await quarantine.forget(id)).toBe(false);
			}

			expect(await quarantine.forget(42 as unknown as string)).toBe(false);
			expect((await quarantine.list()).map(({ id }) => id)).toEqual(['high:8-0']);
		});
	});

	test('flush deletes every priority and counts what it deleted', async () => {
		await withQuarantine(async (redis, keys, quarantine) => {
			for (const key of keys.map(streamDeadLetterKey)) {
				await redis.send('XADD', [key, '*', 'payload', 'a']);
			}

			await redis.send('XADD', [streamDeadLetterKey(keys[2]), '*', 'payload', 'b']);

			expect(await quarantine.flush()).toBe(4);
			expect(await quarantine.flush()).toBe(0);
			expect(await quarantine.list()).toEqual([]);

			for (const key of keys.map(streamDeadLetterKey)) {
				expect(await redis.send('EXISTS', [key])).toBe(0);
			}
		});
	});

	test('flush validates every key before deleting any quarantine', async () => {
		await withQuarantine(async (redis, keys, quarantine) => {
			const high = streamDeadLetterKey(keys[0]);

			const low = streamDeadLetterKey(keys[2]);

			await redis.send('XADD', [high, '1-0', 'payload', 'keep']);
			await redis.set(low, 'not a quarantine');

			await expect(quarantine.flush()).rejects.toThrow('Unexpected queue quarantine key type');
			expect(await redis.send('XRANGE', [high, '-', '+'])).toEqual([['1-0', ['payload', 'keep']]]);
			expect(await redis.get(low)).toBe('not a quarantine');

			await redis.del(low);
			await redis.send('LPUSH', [low, 'not a stream']);

			await expect(quarantine.flush()).rejects.toThrow('Unexpected queue quarantine key type');
			expect(await redis.send('XLEN', [high])).toBe(1);
			expect(await redis.send('LRANGE', [low, '0', '-1'])).toEqual(['not a stream']);
		});
	});
});
