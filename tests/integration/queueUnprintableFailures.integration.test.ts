import { describe, expect, test } from 'bun:test';

import { RedisClient } from 'bun';

import type { DurableListener } from '#core/events/outbox/index';
import { Job } from '#core/queue/index';
import { JobRegistry } from '#core/queue/jobRegistry';
import { createRedisQueueQuarantine } from '#core/queue/queueQuarantine';
import type { QueueServices } from '#core/queue/queueServices';
import { streamQueueKey } from '#core/queue/redisQueueKeys';
import { RedisStreamsQueue } from '#core/queue/redisStreams';
import { STREAM_GROUP, streamRetryKey } from '#core/queue/redisStreamsProtocol';
import { RedisStreamsWorker } from '#core/queue/redisStreamsWorker';
import { ResilientQueue } from '#core/queue/resilientQueue';

import { withOutboxes } from '../helpers/outboxApplication';
import { withQueuePersistence } from '../helpers/queuePersistence';

const redisUrl = process.env.REDIS_URL?.trim() ?? '';

/**
 * Values whose string conversion throws, and an Error whose stack cannot be read. Each is
 * created fresh per throw: a revoked proxy cannot be reused for anything.
 */
const unprintable: Record<string, () => unknown> = {
	'a null-prototype object': () => Object.assign(Object.create(null), { code: 'E_UPSTREAM' }),
	'an object whose toString throws': () => ({
		toString() {
			throw new Error('no string form');
		},
	}),
	'an object whose Symbol.toPrimitive throws': () => ({
		[Symbol.toPrimitive]() {
			throw new Error('no primitive form');
		},
	}),
	'a revoked proxy': () => {
		const { proxy, revoke } = Proxy.revocable({}, {});

		revoke();

		return proxy;
	},
	'an Error whose stack getter throws': () =>
		Object.defineProperty(new Error('hidden'), 'stack', {
			get() {
				throw new Error('no stack');
			},
		}),
};

const expectedException: Record<string, string> = {
	'an Error whose stack getter throws': 'Unprintable thrown value (Error).',
};

function exceptionFor(kind: string): string {
	return expectedException[kind] ?? 'Unprintable thrown value (NonError).';
}

function queueKeys(name: string): [string, string, string] {
	const prefix = `${name}-${crypto.randomUUID()}:queue`;

	return [`${prefix}:high`, `${prefix}:default`, `${prefix}:low`];
}

function failingJob(kind: string, calls: { count: number }) {
	return new (class extends Job {
		override readonly maxAttempts = 1;
		async handle() {
			calls.count++;
			throw unprintable[kind]?.();
		}
	})();
}

const transports = {
	/** A Redis Streams worker settles the delivery: one row, and the entry is acknowledged. */
	'Redis Streams': async (kind: string, services: QueueServices) => {
		const registry = new JobRegistry();

		const calls = { count: 0 };

		const job = failingJob(kind, calls);

		registry.register('unprintable.job', () => job);
		registry.track('unprintable.job', job);
		const keys = queueKeys('unprintable');

		const queue = new RedisStreamsQueue(redisUrl, registry, keys);

		const worker = new RedisStreamsWorker(redisUrl, services, registry, 0, keys);

		const client = new RedisClient(redisUrl);

		try {
			await queue.dispatch(job, {});
			expect(await worker.processNext()).toBe(true);
			expect(calls.count).toBe(1);
			expect(await client.send('XPENDING', [streamQueueKey(keys[1]), STREAM_GROUP])).toEqual([
				0,
				null,
				null,
				null,
			]);
		} finally {
			worker.close();
			queue.close();
			await client.del(...keys.map((key) => streamQueueKey(key)));
			client.close();
		}
	},
	/** The sync driver records the terminal failure and resolves the dispatch. */
	sync: async (kind: string, services: QueueServices) => {
		const registry = new JobRegistry();

		const calls = { count: 0 };

		const job = failingJob(kind, calls);

		registry.register('unprintable.job', () => job);
		registry.track('unprintable.job', job);
		const queue = new ResilientQueue(services, registry);

		try {
			expect(await queue.dispatch(job, {})).toBeUndefined();
			expect(calls.count).toBe(1);
		} finally {
			await queue.close();
		}
	},
} as const;

describe('a job that throws a value with no string form', () => {
	for (const [transport, deliver] of Object.entries(transports)) {
		describe.skipIf(transport === 'Redis Streams' && !redisUrl)(transport, () => {
			for (const kind of Object.keys(unprintable)) {
				test(`records ${kind} as one failed job`, async () => {
					await withQueuePersistence(async ({ services }) => {
						await deliver(kind, services);
						const failures = await services.listRecent();

						expect(failures).toHaveLength(1);
						expect(failures[0]).toMatchObject({
							job_name: 'unprintable.job',
							exception: `Job handler failed\n${exceptionFor(kind)}`,
						});
					});
				});
			}
		});
	}
});

describe.skipIf(!redisUrl)('the Streams delivery limit', () => {
	test('quarantines a job whose code ran when its retry could not be stored', async () => {
		await withQueuePersistence(async ({ services }) => {
			const registry = new JobRegistry();

			let calls = 0;

			const keys = queueKeys('unsettled');

			const retries = streamRetryKey(keys[1]);

			const client = new RedisClient(redisUrl);

			// The handler fails, and Redis cannot store its retry under a key of another type.
			const job = new (class extends Job {
				override readonly maxAttempts = 10;
				async handle() {
					calls++;
					await client.set(retries, 'occupied');
					throw new Error('retryable failure');
				}
			})();

			registry.register('unsettled.job', () => job);
			registry.track('unsettled.job', job);

			const queue = new RedisStreamsQueue(redisUrl, registry, keys);

			const quarantine = createRedisQueueQuarantine({
				redisUrl,
				keys,
			});

			const stream = streamQueueKey(keys[1]);

			try {
				await queue.dispatch(job, {});

				for (let delivery = 1; delivery <= 5; delivery++) {
					if (delivery > 1) {
						const [[id, consumer]] = (await client.send('XPENDING', [
							stream,
							STREAM_GROUP,
							'-',
							'+',
							'1',
						])) as [[string, string]];

						await client.send('XCLAIM', [
							stream,
							STREAM_GROUP,
							consumer,
							'0',
							id,
							'IDLE',
							'600000',
							'JUSTID',
						]);
					}

					const worker = new RedisStreamsWorker(redisUrl, services, registry, 0, keys);

					try {
						expect(await worker.processNext()).toBe(true);
					} finally {
						worker.close();
						// The next poll reads the retries before it takes the entry again.
						await client.del(retries);
					}

					expect(await quarantine.list()).toHaveLength(delivery < 5 ? 0 : 1);
				}

				expect(calls).toBe(5);
				expect((await quarantine.list())[0]?.reason).toBe('QUEUE_FAILURE_STORAGE_UNAVAILABLE');
				expect(await client.send('XLEN', [stream])).toBe(0);
			} finally {
				await quarantine.flush();
				quarantine.close();
				queue.close();
				await client.del(...keys.map((key) => streamQueueKey(key)));
				client.close();
			}
		});
	});

	test('keeps redelivering, without limit, a job whose execution could not start', async () => {
		await withQueuePersistence(async ({ services }) => {
			const registry = new JobRegistry();

			const job = new (class extends Job {
				async handle() {}
			})();

			registry.register('unstarted.job', () => job);
			registry.track('unstarted.job', job);
			const keys = queueKeys('unstarted');

			const queue = new RedisStreamsQueue(redisUrl, registry, keys);

			const quarantine = createRedisQueueQuarantine({
				redisUrl,
				keys,
			});

			const client = new RedisClient(redisUrl);

			// A database outage before the attempt opens: nothing ran, so nothing is quarantined.
			const unavailable: QueueServices = {
				...services,
				runAttempt: async () => {
					throw new Error('connection refused');
				},
			};

			const stream = streamQueueKey(keys[1]);

			try {
				await queue.dispatch(job, {});

				for (let delivery = 1; delivery <= 6; delivery++) {
					if (delivery > 1) {
						const [[id, consumer]] = (await client.send('XPENDING', [
							stream,
							STREAM_GROUP,
							'-',
							'+',
							'1',
						])) as [[string, string]];

						await client.send('XCLAIM', [
							stream,
							STREAM_GROUP,
							consumer,
							'0',
							id,
							'IDLE',
							'600000',
							'JUSTID',
						]);
					}

					const worker = new RedisStreamsWorker(redisUrl, unavailable, registry, 0, keys);

					try {
						expect(await worker.processNext()).toBe(true);
					} finally {
						worker.close();
					}
				}

				expect(await quarantine.list()).toEqual([]);
				expect(await client.send('XLEN', [stream])).toBe(1);
			} finally {
				quarantine.close();
				queue.close();
				await client.del(...keys.map((key) => streamQueueKey(key)));
				client.close();
			}
		});
	});
});

describe('an outbox listener that throws a value with no string form', () => {
	const listener = (kind: string): DurableListener => ({
		name: 'receipt',
		event: 'orders.created',
		handle: async () => {
			throw unprintable[kind]?.();
		},
	});

	for (const kind of Object.keys(unprintable)) {
		test(`records ${kind} as a listener failure`, async () => {
			await withOutboxes([{ listeners: [listener(kind)] }], async (fixture) => {
				const [outbox] = fixture.outboxes;

				if (!outbox) {
					throw new Error('Missing fixture coordinator');
				}

				await fixture.publish(outbox, `unprintable-${crypto.randomUUID()}`);
				expect(await outbox.processNext()).toBe(true);
				expect(await fixture.delivery()).toMatchObject([
					{ status: 'pending', attempts: 1, error_code: 'listener_failed' },
				]);
			});
		});
	}
});
