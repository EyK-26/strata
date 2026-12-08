import { afterEach, describe, expect, test } from 'bun:test';

import {
	collectQueueMetrics,
	type QueuePrioritySnapshot,
	readRedisQueueDepth,
	readRedisQueueSnapshot,
	type RedisQueueSnapshot,
	renderRedisQueueMetrics,
} from '@getstrata/core/queue/queueMetrics';
import { queueKeyForPriority } from '@getstrata/core/queue/redisQueue';
import { RedisClient } from 'bun';

import { restoreEnvVar } from '../helpers/restoreEnv';
import { type ScriptedRedisServer, startScriptedRedis } from '../helpers/scriptedRedisServer';

const redisUrl = process.env.REDIS_URL ?? 'redis://localhost:6379';

const noFailures = { listRecent: async () => [] };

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
	scripted = startScriptedRedis((command) => (command[0] === 'EVAL' ? reply : '+OK\r\n'));

	return scripted.url;
}

const healthyRow: QueuePrioritySnapshot = {
	priority: 'high',
	unfinished: 0,
	ready: 0,
	inflight: 0,
	inflightCapped: false,
	retryDue: 0,
	retryWaiting: 0,
	quarantined: 0,
	oldestStreamEntryAgeSeconds: null,
};

function snapshotWith(patch: Partial<QueuePrioritySnapshot>): RedisQueueSnapshot {
	return {
		transport: 'streams',
		priorities: [
			{ ...healthyRow, ...patch },
			{ ...healthyRow, priority: 'default' },
			{ ...healthyRow, priority: 'low' },
		],
	};
}

describe('collectQueueMetrics with the Redis driver', () => {
	test('reports zero depth when no Redis URL is configured', async () => {
		const metrics = await collectQueueMetrics(
			{ listRecent: async () => [{}, {}] as never },
			{ driver: 'redis' },
		);

		expect(metrics).toEqual({
			driver: 'redis',
			pending: { high: 0, default: 0, low: 0, total: 0 },
			failedCount: 2,
		});
	});

	test('reads shared list depth from Redis per priority', async () => {
		const previous = process.env.APP_KEY_PREFIX;

		process.env.APP_KEY_PREFIX = `queue-metrics-${crypto.randomUUID()}`;
		const client = new RedisClient(redisUrl);

		const high = queueKeyForPriority('high');

		const low = queueKeyForPriority('low');

		try {
			await client.send('RPUSH', [high, 'a', 'b']);
			await client.send('RPUSH', [low, 'c']);

			const metrics = await collectQueueMetrics(noFailures, {
				driver: 'redis',
				redisUrl,
				transport: 'lists',
			});

			expect(metrics.pending).toEqual({ high: 2, default: 0, low: 1, total: 3 });
		} finally {
			await client.del(high, low);
			client.close();
			restoreEnvVar('APP_KEY_PREFIX', previous);
		}
	});

	test('rejects an unknown depth transport before connecting', async () => {
		await expect(readRedisQueueDepth(redisUrl, 'pubsub' as never)).rejects.toThrow(
			'Invalid queue metrics transport.',
		);
		await expect(
			readRedisQueueSnapshot(redisUrl, { transport: 'pubsub' as never }),
		).rejects.toThrow('Invalid queue metrics transport.');
	});
});

describe('readRedisQueueSnapshot rejects malformed Redis replies', () => {
	test('a reply that is not a nine-field array', async () => {
		await expect(readRedisQueueSnapshot(serveEval('*1\r\n:1\r\n'))).rejects.toThrow(
			'Invalid queue metrics response.',
		);
	});

	test('non-numeric or out-of-range counters', async () => {
		await expect(
			readRedisQueueSnapshot(
				serveEval(evalReply(['0', '0', 'NaN', '0', '0', '0', '0', '-1', '-1'])),
			),
		).rejects.toThrow('Invalid queue metrics values.');
	});

	test('impossible lateness, capped flag or age values', async () => {
		await expect(
			readRedisQueueSnapshot(
				serveEval(evalReply(['0', '0', '0', '0', '0', '0', '0', '-1', '-0.5'])),
			),
		).rejects.toThrow('Invalid queue metrics values.');
		scripted?.stop();
		await expect(
			readRedisQueueSnapshot(serveEval(evalReply(['0', '0', '0', '2', '0', '0', '0', '-1', '-1']))),
		).rejects.toThrow('Invalid queue metrics values.');
		scripted?.stop();
		await expect(
			readRedisQueueSnapshot(
				serveEval(evalReply(['0', '0', '0', '0', '0', '0', '0', '-1', '-1'])),
				{
					transport: 'streams',
				},
			),
		).rejects.toThrow('Invalid queue metrics values.');
	});
});

describe('renderRedisQueueMetrics rejects invalid snapshots', () => {
	test('wrong transport or priority set', () => {
		expect(() =>
			renderRedisQueueMetrics({ ...snapshotWith({}), transport: 'pubsub' as never }),
		).toThrow('Invalid queue metrics snapshot.');
		expect(() =>
			renderRedisQueueMetrics({
				transport: 'lists',
				priorities: [healthyRow, healthyRow, healthyRow],
			}),
		).toThrow('Invalid queue metrics snapshot.');
	});

	test('invalid row values', () => {
		const invalidRows: Partial<QueuePrioritySnapshot>[] = [
			{ unfinished: -1 },
			{ inflightCapped: 1 as never },
			{ ready: 1.5 },
			{ retryActionableLatenessSeconds: -1 },
			{ oldestStreamEntryAgeSeconds: Number.POSITIVE_INFINITY },
		];

		for (const patch of invalidRows) {
			expect(() => renderRedisQueueMetrics(snapshotWith(patch))).toThrow(
				'Invalid queue metrics snapshot.',
			);
		}

		expect(() =>
			renderRedisQueueMetrics({
				transport: 'streams',
				priorities: [
					{ ...healthyRow, priority: 'urgent' as never },
					{ ...healthyRow, priority: 'default' },
					{ ...healthyRow, priority: 'low' },
				],
			}),
		).toThrow('Invalid queue metrics snapshot.');
	});
});
