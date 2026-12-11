import { describe, expect, test } from 'bun:test';

import {
	createRedisQueueQuarantine,
	type QueueQuarantine,
} from '@getstrata/core/queue/queueQuarantine';
import { queueInvalidKey } from '@getstrata/core/queue/redisQueue';
import { streamDeadLetterKey } from '@getstrata/core/queue/redisStreams';
import { RedisClient } from 'bun';

/**
 * The quarantine reader against every format a Redis worker has stored. Releases before 7.0
 * pushed the raw message onto the list quarantine and added `sourceId` and `payload` to the
 * stream quarantine (checked in v3.8.0, v4.0.1 and v5.0.0); 7.0 adds the reason and, for lists,
 * the time. The admission failure tests prove each worker writes what this reader reads.
 */
const redisUrl = process.env.REDIS_URL?.trim() ?? '';

type Keys = readonly [string, string, string];

async function withQuarantine(
	transport: 'lists' | 'streams',
	run: (redis: RedisClient, keys: Keys, quarantine: QueueQuarantine) => Promise<void>,
): Promise<void> {
	const base = `strata:test:quarantine:${crypto.randomUUID()}`;

	const keys: Keys = [`${base}:high`, `${base}:default`, `${base}:low`];

	const redis = new RedisClient(redisUrl);

	const quarantine = createRedisQueueQuarantine({ redisUrl, transport, keys });

	try {
		await run(redis, keys, quarantine);
	} finally {
		quarantine.close();
		await redis.del(...keys.map(queueInvalidKey), ...keys.map(streamDeadLetterKey));
		redis.close();
	}
}

const sha1 = (value: string) => new Bun.CryptoHasher('sha1').update(value).digest('hex');

const record = (reason: string, quarantinedAt: number, payload: string) =>
	JSON.stringify({ reason, quarantinedAt, payload });

describe('queue quarantine options', () => {
	test('requires a Redis URL and a Redis transport', () => {
		expect(() => createRedisQueueQuarantine({ redisUrl: ' ', transport: 'lists' })).toThrow(
			'Queue quarantine requires a Redis URL.',
		);
		expect(() =>
			createRedisQueueQuarantine({
				redisUrl: 'redis://localhost:6379',
				transport: 'kafka' as 'lists',
			}),
		).toThrow('Queue quarantine requires the lists or streams transport.');
	});
});

describe.skipIf(!redisUrl)('list queue quarantine', () => {
	test('reads the 7.0 record and every message an earlier release pushed raw', async () => {
		await withQuarantine('lists', async (redis, keys, quarantine) => {
			const at = Date.UTC(2026, 11, 1, 12);

			const current = record('QUEUE_HANDOFF_INVALID', at, '{"name":"report","attempts":0}');

			// Releases before 7.0: the raw message, whatever it was.
			const legacyJson = '{not json';

			const legacyEnvelope = '{"name":"report","payload":{},"extra":true}';

			// Shaped like a record, but its reason is not one: still a raw message.
			const lookalike = record('SOMETHING_ELSE', at, 'x');

			await redis.send('LPUSH', [queueInvalidKey(keys[1]), legacyJson, legacyEnvelope, current]);
			await redis.send('LPUSH', [queueInvalidKey(keys[0]), lookalike]);

			expect(await quarantine.list()).toEqual([
				{
					id: `high:${sha1(lookalike)}`,
					priority: 'high',
					reason: null,
					quarantinedAt: null,
					payload: lookalike,
				},
				{
					id: `default:${sha1(current)}`,
					priority: 'default',
					reason: 'QUEUE_HANDOFF_INVALID',
					quarantinedAt: new Date(at),
					payload: '{"name":"report","attempts":0}',
				},
				{
					id: `default:${sha1(legacyEnvelope)}`,
					priority: 'default',
					reason: null,
					quarantinedAt: null,
					payload: legacyEnvelope,
				},
				{
					id: `default:${sha1(legacyJson)}`,
					priority: 'default',
					reason: null,
					quarantinedAt: null,
					payload: legacyJson,
				},
			]);
		});
	});

	test('lists the newest messages of each priority up to the limit', async () => {
		await withQuarantine('lists', async (redis, keys, quarantine) => {
			await redis.send('LPUSH', [queueInvalidKey(keys[2]), 'old', 'new']);
			await redis.send('LPUSH', [queueInvalidKey(keys[0]), 'urgent']);

			expect((await quarantine.list(1)).map(({ payload }) => payload)).toEqual(['urgent', 'new']);

			for (const limit of [0, 1001, 1.5]) {
				await expect(quarantine.list(limit)).rejects.toThrow(
					'Quarantine listing limit must be between 1 and 1000.',
				);
			}
		});
	});

	test('forgets one message by id, once, wherever it is in the list', async () => {
		await withQuarantine('lists', async (redis, keys, quarantine) => {
			const key = queueInvalidKey(keys[1]);

			// More than one page of messages, with the target at the far end.
			await redis.send('LPUSH', [
				key,
				'target',
				...Array.from({ length: 1200 }, (_, index) => `filler-${index}`),
			]);

			expect(await quarantine.forget(`default:${sha1('target')}`)).toBe(true);
			expect(await quarantine.forget(`default:${sha1('target')}`)).toBe(false);
			expect(await redis.llen(key)).toBe(1200);
			expect(await quarantine.forget(`default:${sha1('filler-0')}`)).toBe(true);
			expect(await redis.llen(key)).toBe(1199);

			for (const id of ['', 'no-separator', `:${sha1('filler-1')}`, `urgent:${sha1('filler-1')}`]) {
				expect(await quarantine.forget(id)).toBe(false);
			}

			expect(await quarantine.forget(42 as unknown as string)).toBe(false);
			expect(await redis.llen(key)).toBe(1199);
		});
	});

	test('flush deletes every priority and counts what it deleted', async () => {
		await withQuarantine('lists', async (redis, keys, quarantine) => {
			await redis.send('LPUSH', [queueInvalidKey(keys[0]), 'a']);
			await redis.send('LPUSH', [queueInvalidKey(keys[2]), 'b', 'c']);

			expect(await quarantine.flush()).toBe(3);
			expect(await quarantine.flush()).toBe(0);
			expect(await quarantine.list()).toEqual([]);
		});
	});

	test('flush refuses a quarantine key holding anything but a list or stream', async () => {
		await withQuarantine('lists', async (redis, keys, quarantine) => {
			await redis.set(queueInvalidKey(keys[1]), 'not a quarantine');

			await expect(quarantine.flush()).rejects.toThrow('Unexpected queue quarantine key type');
			expect(await redis.get(queueInvalidKey(keys[1]))).toBe('not a quarantine');
		});
	});
});

describe.skipIf(!redisUrl)('stream queue quarantine', () => {
	test('reads 7.0 entries and entries an earlier release added without a reason', async () => {
		await withQuarantine('streams', async (redis, keys, quarantine) => {
			const key = streamDeadLetterKey(keys[1]);

			// Releases before 7.0.
			await redis.send('XADD', [key, '1764590400000-0', 'sourceId', '1-0', 'payload', '{not json']);
			// 7.0.
			await redis.send('XADD', [
				key,
				'1764590400001-0',
				'sourceId',
				'2-0',
				'payload',
				'{"name":"report"}',
				'reason',
				'QUEUE_CONTROL_INVALID',
			]);
			// No payload field at all: listed with an empty payload rather than failing.
			await redis.send('XADD', [streamDeadLetterKey(keys[2]), '5-0', 'sourceId', '3-0']);

			expect(await quarantine.list()).toEqual([
				{
					id: 'default:1764590400001-0',
					priority: 'default',
					reason: 'QUEUE_CONTROL_INVALID',
					quarantinedAt: new Date(1764590400001),
					payload: '{"name":"report"}',
				},
				{
					id: 'default:1764590400000-0',
					priority: 'default',
					reason: null,
					quarantinedAt: new Date(1764590400000),
					payload: '{not json',
				},
				{
					id: 'low:5-0',
					priority: 'low',
					reason: null,
					quarantinedAt: new Date(5),
					payload: '',
				},
			]);
			expect((await quarantine.list(1)).map(({ id }) => id)).toEqual([
				'default:1764590400001-0',
				'low:5-0',
			]);
		});
	});

	test('forgets one entry by id, once', async () => {
		await withQuarantine('streams', async (redis, keys, quarantine) => {
			const key = streamDeadLetterKey(keys[0]);

			await redis.send('XADD', [key, '7-0', 'payload', 'a']);
			await redis.send('XADD', [key, '8-0', 'payload', 'b']);

			expect(await quarantine.forget('high:7-0')).toBe(true);
			expect(await quarantine.forget('high:7-0')).toBe(false);

			for (const id of ['high:not-an-entry', 'default:8-0', 'high:8']) {
				expect(await quarantine.forget(id)).toBe(false);
			}

			expect((await quarantine.list()).map(({ id }) => id)).toEqual(['high:8-0']);
		});
	});

	test('flush deletes every priority and counts what it deleted', async () => {
		await withQuarantine('streams', async (redis, keys, quarantine) => {
			await redis.send('XADD', [streamDeadLetterKey(keys[1]), '*', 'payload', 'a']);
			await redis.send('XADD', [streamDeadLetterKey(keys[2]), '*', 'payload', 'b']);

			expect(await quarantine.flush()).toBe(2);
			expect(await quarantine.list()).toEqual([]);
		});
	});
});
