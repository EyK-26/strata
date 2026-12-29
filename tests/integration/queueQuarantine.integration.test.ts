import { describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { RedisClient } from 'bun';

import { openEnvironmentQuarantine } from '#cli/queueQuarantine';
import { serializeQueueJobEnvelope } from '#core/queue/jobEnvelope';
import {
	createRedisQueueQuarantine,
	type QueueQuarantine,
	type QueueQuarantineRecoveryServices,
} from '#core/queue/queueQuarantine';
import { createQueueServices } from '#core/queue/queueServices';
import { streamQueueKey } from '#core/queue/redisQueueKeys';
import { streamDeadLetterKey } from '#core/queue/redisStreamsProtocol';

import { runInEnvironment } from '../helpers/commandLine';
import { withQueuePersistence } from '../helpers/queuePersistence';
import { captureConsole } from '../unit/cli/helpers';

const redisUrl = process.env.REDIS_URL?.trim() ?? '';

type Keys = readonly [string, string, string];

function required<T>(value: T | undefined): T {
	if (value === undefined) {
		throw new Error('Missing test fixture value');
	}

	return value;
}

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

type RecordedFailure = Parameters<QueueQuarantineRecoveryServices['recordFailure']>[0];

/** Services that admit everything but a `tampered` handoff and record into memory. */
function recoveryServices(
	overrides: Partial<QueueQuarantineRecoveryServices> = {},
): QueueQuarantineRecoveryServices & { readonly records: RecordedFailure[] } {
	const records: RecordedFailure[] = [];

	return {
		records,
		admit: (job) =>
			job.handoff === 'tampered' ? { quarantine: 'QUEUE_HANDOFF_INVALID' } : { accepted: true },
		assertStorageReady: async () => {},
		recordFailure: async (input) => {
			records.push(input);

			return {} as Awaited<ReturnType<QueueQuarantineRecoveryServices['recordFailure']>>;
		},
		...overrides,
	};
}

function storageUnavailable(redis: RedisClient, key: string, id: string, fields: string[]) {
	return redis.send('XADD', [key, id, ...fields, 'reason', 'QUEUE_FAILURE_STORAGE_UNAVAILABLE']);
}

function deliveryKey(queueKey: string, sourceId: string, jobId: string): string {
	return new Bun.CryptoHasher('sha256')
		.update(JSON.stringify([streamQueueKey(queueKey), sourceId, jobId]))
		.digest('hex');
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
			await redis.send('XADD', [key, '*', 'payload', prefix, 'reason', 'QUEUE_HANDOFF_INVALID']);
			const messages = await quarantine.list();

			expect(messages.map((message) => message.payload)).toEqual([prefix]);
		} finally {
			quarantine.close();
			await redis.del(key);
			redis.close();
		}
	});

	test('the commands read the queue of the application, whose name is the default prefix', async () => {
		const name = `quarantine-${crypto.randomUUID()}`;

		const root = await mkdtemp(join(tmpdir(), 'strata-quarantine-'));

		const app = { root, application: join(root, 'src/app.ts') };

		const key = streamDeadLetterKey(`${name}:queue:default`);

		const redis = new RedisClient(redisUrl);

		const output = captureConsole();

		const { APP_KEY_PREFIX: _, ...environment } = process.env;

		try {
			await mkdir(join(root, 'src'));
			await writeFile(
				app.application,
				`import { defineApplication } from ${JSON.stringify(join(import.meta.dir, '../../src/bootstrap/application.ts'))};\n\nexport default defineApplication({ name: ${JSON.stringify(name)} });\n`,
			);
			await redis.send('XADD', [key, '*', 'payload', name, 'reason', 'QUEUE_HANDOFF_INVALID']);
			await runInEnvironment(app, 'queue:quarantined', ['--json'], environment);
			expect(JSON.parse(output.logs.at(-1) ?? '')).toMatchObject([{ preview: name }]);
			await runInEnvironment(app, 'queue:flush-quarantined', ['--force'], environment);
			expect(output.logs.at(-1)).toBe('Deleted 1 quarantined message(s).');
			expect(await redis.exists(key)).toBe(false);
		} finally {
			output.restore();
			await redis.del(key);
			redis.close();
			await rm(root, { recursive: true, force: true });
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
				'{"version":3,"name":"report"}',
				'reason',
				'QUEUE_HANDOFF_INVALID',
			]);

			expect(await quarantine.list()).toEqual([
				{
					id: 'default:1764590400001-0',
					priority: 'default',
					reason: 'QUEUE_HANDOFF_INVALID',
					quarantinedAt: new Date(1764590400001),
					payload: '{"version":3,"name":"report"}',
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

	test('recovery records storage-unavailable entries as the worker would, then deletes them', async () => {
		await withQuarantine(async (redis, keys, quarantine) => {
			const [high, normal] = keys.map(streamDeadLetterKey) as [string, string, string];

			const envelope = {
				name: 'report',
				payload: { order: 7 },
				jobId: `${streamQueueKey(keys[0])}/b7d7a3a0-7f43-4b8e-9f0c-1b5a3c8d9e01`,
				handoff: 'signed',
				attempts: 2,
			};

			await storageUnavailable(redis, high, '10-0', [
				'sourceId',
				'3-1',
				'payload',
				serializeQueueJobEnvelope(envelope),
			]);
			const digestJobId = `${streamQueueKey(keys[1])}/0b9d2c4e-5a61-4f7e-8c3d-2e1f0a9b8c7d`;

			await storageUnavailable(redis, normal, '11-0', [
				'sourceId',
				'4-0',
				'payload',
				serializeQueueJobEnvelope({
					name: 'digest',
					jobId: digestJobId,
					attempts: 0,
					payload: {},
				}),
			]);
			await redis.send('XADD', [
				normal,
				'12-0',
				'sourceId',
				'5-0',
				'payload',
				'{"version":3,"name":"other","jobId":"other-1","attempts":0,"payload":{}}',
				'reason',
				'QUEUE_HANDOFF_INVALID',
			]);

			const services = recoveryServices();

			expect(await quarantine.recoverStorageUnavailable(services)).toEqual({
				recovered: 2,
				retained: [],
			});

			const exception =
				'Failure storage was unavailable through the Streams delivery limit; recovered from queue quarantine.';

			expect(services.records).toEqual([
				{
					jobName: 'report',
					jobId: envelope.jobId,
					handoff: 'signed',
					deliveryKey: deliveryKey(keys[0], '3-1', envelope.jobId),
					payload: { order: 7 },
					exception,
				},
				{
					jobName: 'digest',
					jobId: digestJobId,
					deliveryKey: deliveryKey(keys[1], '4-0', digestJobId),
					payload: {},
					exception,
				},
			]);
			expect((await quarantine.list()).map(({ id }) => id)).toEqual(['default:12-0']);
			expect(await quarantine.recoverStorageUnavailable(services)).toEqual({
				recovered: 0,
				retained: [],
			});
			expect(services.records).toHaveLength(2);
		});
	});

	test('recovery keeps every entry that fails a check and records none of them', async () => {
		await withQuarantine(async (redis, keys, quarantine) => {
			const key = streamDeadLetterKey(keys[2]);

			const valid = '{"version":3,"name":"report","jobId":"report-1","attempts":0,"payload":{}}';

			await storageUnavailable(redis, key, '1-0', ['payload', valid]);
			await storageUnavailable(redis, key, '2-0', ['sourceId', 'abc', 'payload', valid]);
			await storageUnavailable(redis, key, '3-0', ['sourceId', '9-0', 'payload', '{not json']);
			await storageUnavailable(redis, key, '4-0', ['sourceId', '9-1']);
			await storageUnavailable(redis, key, '5-0', [
				'sourceId',
				'9-2',
				'payload',
				'{"version":3,"name":"report","jobId":"report-1","attempts":0,"payload":{},"handoff":"tampered"}',
			]);
			await storageUnavailable(redis, key, '6-0', [
				'sourceId',
				'9-3',
				'payload',
				'{"version":3,"name":"explodes","jobId":"explodes-1","attempts":0,"payload":{}}',
			]);
			// A stored message without its job id is never recorded under a derived one.
			await storageUnavailable(redis, key, '7-0', [
				'sourceId',
				'9-4',
				'payload',
				'{"version":3,"name":"report","attempts":0,"payload":{}}',
			]);

			const unused = () => {
				throw new Error('Admission runs nothing.');
			};

			const broken = createQueueServices({
				invoke: unused,
				recoveryEnvelope: unused,
				attemptEnvelope: () => {
					throw new Error('verifier unavailable');
				},
			});

			const services = recoveryServices({
				admit: (job, context) => {
					if (job.name === 'explodes') {
						return broken.admit(job, context);
					}

					return job.handoff === 'tampered'
						? { quarantine: 'QUEUE_HANDOFF_INVALID' }
						: { accepted: true };
				},
			});

			expect(await quarantine.recoverStorageUnavailable(services)).toEqual({
				recovered: 0,
				retained: [
					{ id: 'low:1-0', reason: 'source entry id missing or invalid' },
					{ id: 'low:2-0', reason: 'source entry id missing or invalid' },
					{ id: 'low:3-0', reason: 'QUEUE_ENVELOPE_INVALID' },
					{ id: 'low:4-0', reason: 'QUEUE_ENVELOPE_INVALID' },
					{ id: 'low:5-0', reason: 'QUEUE_HANDOFF_INVALID' },
					{ id: 'low:6-0', reason: 'admission check failed' },
					{ id: 'low:7-0', reason: 'QUEUE_ENVELOPE_INVALID' },
				],
			});
			expect(services.records).toEqual([]);
			expect(await redis.send('XLEN', [key])).toBe(7);
		});
	});

	test('recovery keeps a message whose record is refused and goes on with the next', async () => {
		await withQuarantine(async (redis, keys, quarantine) => {
			const key = streamDeadLetterKey(keys[1]);

			for (const [id, name] of [
				['1-0', 'first'],
				// PostgreSQL holds no NUL in a text column.
				['2-0', 'sec\0ond'],
				['3-0', 'third'],
			] as const) {
				await storageUnavailable(redis, key, id, [
					'sourceId',
					id,
					'payload',
					serializeQueueJobEnvelope({ jobId: crypto.randomUUID(), attempts: 0, name, payload: {} }),
				]);
			}

			await withQueuePersistence(async ({ run, services }) => {
				const sql = (text: string) => run((database) => database.execute({ text, params: [] }));

				// Storage that does not answer: nothing is recorded or deleted.
				await sql('ALTER TABLE failed_job RENAME TO unavailable_failed_job');
				await expect(quarantine.recoverStorageUnavailable(services)).rejects.toThrow(
					'Failed-job storage is unavailable.',
				);
				expect(await redis.send('XLEN', [key])).toBe(3);
				await sql('ALTER TABLE unavailable_failed_job RENAME TO failed_job');

				expect(await quarantine.recoverStorageUnavailable(services)).toEqual({
					recovered: 2,
					retained: [
						{ id: 'default:2-0', reason: 'its failed job was refused', error: expect.any(Error) },
					],
				});
				expect((await services.listRecent()).map((record) => record.job_name).sort()).toEqual([
					'first',
					'third',
				]);
				expect((await quarantine.list()).map(({ id }) => id)).toEqual(['default:2-0']);
			});
		});
	});

	test('recovery reads past its page size in every priority', async () => {
		await withQuarantine(async (redis, keys, quarantine) => {
			const counts = [99, 100, 101] as const;

			for (const [index, count] of counts.entries()) {
				const key = streamDeadLetterKey(required(keys[index]));

				for (let entry = 1; entry <= count; entry++) {
					await storageUnavailable(redis, key, `${entry}-0`, [
						'sourceId',
						`${entry}-0`,
						'payload',
						serializeQueueJobEnvelope({
							jobId: crypto.randomUUID(),
							attempts: 0,
							name: `job-${index}`,
							payload: { entry },
						}),
					]);
				}
			}

			const services = recoveryServices();

			expect(await quarantine.recoverStorageUnavailable(services)).toEqual({
				recovered: 300,
				retained: [],
			});
			expect(new Set(services.records.map(({ deliveryKey }) => deliveryKey)).size).toBe(300);

			for (const key of keys.map(streamDeadLetterKey)) {
				expect(await redis.send('XLEN', [key])).toBe(0);
			}
		});
	});

	test('names the storage-unavailable entry that would record a delivery key', async () => {
		await withQuarantine(async (redis, keys, quarantine) => {
			const low = streamDeadLetterKey(keys[2]);

			const jobId = 'explicit-job-id';

			// Past one page, behind entries of other reasons and entries recovery cannot record.
			for (let entry = 1; entry <= 100; entry++) {
				await storageUnavailable(redis, low, `${entry}-0`, [
					'sourceId',
					`${entry}-0`,
					'payload',
					serializeQueueJobEnvelope({
						jobId: crypto.randomUUID(),
						attempts: 0,
						name: 'filler',
						payload: { entry },
					}),
				]);
			}

			await redis.send('XADD', [
				low,
				'101-0',
				'sourceId',
				'7-0',
				'payload',
				serializeQueueJobEnvelope({ name: 'report', payload: {}, jobId, attempts: 0 }),
				'reason',
				'QUEUE_HANDOFF_INVALID',
			]);
			await storageUnavailable(redis, low, '102-0', [
				'payload',
				'{"version":3,"name":"report","jobId":"report-2","attempts":0,"payload":{}}',
			]);
			await storageUnavailable(redis, low, '103-0', ['sourceId', '7-0', 'payload', '{not json']);
			expect(await quarantine.holding(deliveryKey(keys[2], '7-0', jobId))).toBeNull();

			await storageUnavailable(redis, low, '104-0', [
				'sourceId',
				'7-0',
				'payload',
				serializeQueueJobEnvelope({ name: 'report', payload: {}, jobId, attempts: 0 }),
			]);

			const held = deliveryKey(keys[2], '7-0', jobId);

			expect(await quarantine.holding(held)).toBe('low:104-0');
			// A message without its job id holds no delivery key, not even one derived from its entry.
			await storageUnavailable(redis, low, '105-0', [
				'sourceId',
				'8-0',
				'payload',
				'{"version":3,"name":"report","attempts":0,"payload":{}}',
			]);
			expect(
				await quarantine.holding(deliveryKey(keys[2], '8-0', `${streamQueueKey(keys[2])}/8-0`)),
			).toBeNull();
			// The same source entry on another priority's queue is another delivery.
			expect(await quarantine.holding(deliveryKey(keys[0], '7-0', jobId))).toBeNull();

			expect(await quarantine.recoverStorageUnavailable(recoveryServices())).toMatchObject({
				recovered: 101,
			});
			expect(await quarantine.holding(held)).toBeNull();
		});
	});

	test('concurrent recoveries delete each entry once', async () => {
		await withQuarantine(async (redis, keys, quarantine) => {
			const key = streamDeadLetterKey(keys[0]);

			for (let entry = 1; entry <= 20; entry++) {
				await storageUnavailable(redis, key, `${entry}-0`, [
					'sourceId',
					`${entry}-0`,
					'payload',
					serializeQueueJobEnvelope({
						jobId: crypto.randomUUID(),
						attempts: 0,
						name: 'report',
						payload: { entry },
					}),
				]);
			}

			const other = createRedisQueueQuarantine({ redisUrl, keys });

			try {
				const services = recoveryServices();

				const results = await Promise.all([
					quarantine.recoverStorageUnavailable(services),
					other.recoverStorageUnavailable(services),
				]);

				expect(results.reduce((total, { recovered }) => total + recovered, 0)).toBe(20);
				expect(new Set(services.records.map(({ deliveryKey }) => deliveryKey)).size).toBe(20);
				expect(await redis.send('XLEN', [key])).toBe(0);
			} finally {
				other.close();
			}
		});
	});
});
