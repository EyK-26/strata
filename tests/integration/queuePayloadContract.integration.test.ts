import { describe, expect, test } from 'bun:test';

import { RedisClient } from 'bun';

import { Job, type QueueDispatcher } from '#core/queue/index';
import { JobRegistry } from '#core/queue/jobRegistry';
import { createQueueHandoff } from '#core/queue/queueHandoff';
import { streamQueueKey } from '#core/queue/redisQueueKeys';
import { RedisStreamsQueue } from '#core/queue/redisStreams';
import { ResilientQueue } from '#core/queue/resilientQueue';

import { createIdentityQueue } from '../helpers/identityQueue';

const redisUrl = process.env.REDIS_URL?.trim() ?? '';

const JSON_VALUES =
	'must contain acyclic plain data: strings, finite numbers, booleans, null, plain objects and arrays.';

class PayloadJob extends Job<object> {
	static override readonly jobName = 'payload.contract';
	readonly seen: unknown[] = [];
	async handle(payload: object) {
		this.seen.push(payload);
	}
}

/**
 * Every payload that JSON would drop or change, or that the worker would quarantine, with the
 * one message every driver gives for it.
 */
const rejected: [string, () => unknown, string][] = [
	['an array', () => [1, 2, 3], 'Queue job payload must be a plain object, not an array.'],
	['null', () => null, 'Queue job payload must be a plain object, not null.'],
	['a string', () => 'text', 'Queue job payload must be a plain object, not a string.'],
	[
		'an object whose toJSON returns a primitive',
		() => ({ toJSON: () => 'text' }),
		`Queue job payload ${JSON_VALUES}`,
	],
	[
		'a Map',
		() => ({ value: new Map([[1, 2]]) }),
		'Queue job payload must contain only plain objects and arrays.',
	],
	[
		'a Set',
		() => ({ value: new Set([1]) }),
		'Queue job payload must contain only plain objects and arrays.',
	],
	[
		'a Date',
		() => ({ value: new Date(0) }),
		'Queue job payload must contain only plain objects and arrays.',
	],
	['a BigInt', () => ({ value: 1n }), `Queue job payload ${JSON_VALUES}`],
	['a function', () => ({ value: () => 1 }), `Queue job payload ${JSON_VALUES}`],
	['undefined', () => ({ value: undefined }), `Queue job payload ${JSON_VALUES}`],
	['NaN', () => ({ value: Number.NaN }), `Queue job payload ${JSON_VALUES}`],
	['Infinity', () => ({ value: Number.POSITIVE_INFINITY }), `Queue job payload ${JSON_VALUES}`],
	[
		'a cycle',
		() => {
			const value: Record<string, unknown> = {};

			value.self = value;

			return value;
		},
		`Queue job payload ${JSON_VALUES}`,
	],
	[
		'an accessor',
		() => ({
			get value() {
				return 1;
			},
		}),
		'Queue job payload cannot contain accessors or hidden properties.',
	],
];

interface Driver {
	readonly queue: QueueDispatcher;
	/** Whatever the driver published or ran; empty after every rejection. */
	published(): Promise<unknown[]>;
	close(): Promise<void>;
}

function registryWith(job: PayloadJob): JobRegistry {
	const registry = new JobRegistry();

	registry.register(PayloadJob.jobName, () => job);
	registry.track(PayloadJob.jobName, job);

	return registry;
}

const unusedServices = {
	recordFailure: () => Promise.reject(new Error('A rejected payload never runs.')),
	recordRetryFailure: () => Promise.reject(new Error('A rejected payload never runs.')),
	runAttempt: () => Promise.reject(new Error('A rejected payload never runs.')),
};

const drivers: Record<string, (job: PayloadJob) => Driver> = {
	'Redis Streams': (job) => {
		const prefix = `payload-contract-${crypto.randomUUID()}:queue`;

		const keys: [string, string, string] = [`${prefix}:high`, `${prefix}:default`, `${prefix}:low`];

		const queue = new RedisStreamsQueue(redisUrl, registryWith(job), keys);

		const client = new RedisClient(redisUrl);

		return {
			queue,
			published: async () => {
				const entries = await client.send('XRANGE', [streamQueueKey(keys[1]), '-', '+']);

				return Array.isArray(entries) ? entries : [];
			},
			close: async () => {
				queue.close();
				await client.del(...keys.map((key) => streamQueueKey(key)));
				client.close();
			},
		};
	},
	'sync (application driver)': (job) => {
		const queue = new ResilientQueue(unusedServices, registryWith(job));

		return { queue, published: async () => job.seen, close: () => queue.close() };
	},
	'identity queue': (job) => {
		const registry = registryWith(job);

		const inner = new ResilientQueue(unusedServices, registry);

		return {
			queue: createIdentityQueue(
				inner,
				registry,
				createQueueHandoff({ key: new Uint8Array(32).fill(7), audience: 'payload-contract' }),
				{ actor: { kind: 'system', policy: 'payload.contract' } },
			),
			published: async () => job.seen,
			close: () => inner.close(),
		};
	},
};

describe('every queue driver refuses a payload the worker would not admit unchanged', () => {
	for (const [name, create] of Object.entries(drivers)) {
		describe.skipIf(name === 'Redis Streams' && !redisUrl)(name, () => {
			for (const [kind, payload, message] of rejected) {
				test(`rejects ${kind} before publishing it`, async () => {
					const job = new PayloadJob();

					const driver = create(job);

					try {
						// A JavaScript caller can pass anything the type would refuse.
						const dispatched = driver.queue.dispatch(job, payload() as never);

						await expect(dispatched).rejects.toThrow(new TypeError(message));
						expect(await driver.published()).toEqual([]);
					} finally {
						await driver.close();
					}
				});
			}
		});
	}
});
