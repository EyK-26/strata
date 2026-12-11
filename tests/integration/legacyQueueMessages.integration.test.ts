import { describe, expect, test } from 'bun:test';
import { join } from 'node:path';

import { RedisClient } from 'bun';

import type { ExecutionEnvelope } from '../../src/core/contracts/application';
import { Job, type JobContext } from '../../src/core/queue/index';
import { JobRegistry } from '../../src/core/queue/jobRegistry';
import { createQueueHandoff } from '../../src/core/queue/queueHandoff';
import { createSystemQueueServices } from '../../src/core/queue/queueServices';
import { queueProcessingKey, QueueWorker } from '../../src/core/queue/redisQueue';
import {
	RedisStreamsWorker,
	STREAM_GROUP,
	streamQueueKey,
} from '../../src/core/queue/redisStreams';
import {
	LEGACY_QUEUE_AUDIENCE,
	LEGACY_QUEUE_IDENTITIES,
	LEGACY_QUEUE_JOB,
	LEGACY_QUEUE_KEY,
	LEGACY_QUEUE_PAYLOAD,
	type LegacyQueueFixture,
} from '../fixtures/legacy-queue-messages/scenario';
import { withQueuePersistence } from '../helpers/queuePersistence';

/**
 * Messages stored in Redis by released versions (captured by
 * scripts/capture-legacy-queue-messages.ts) must still run on the current workers after an
 * upgrade: same actor, the tenant resolved from its id, the job handled exactly once.
 */
const redisUrl = process.env.REDIS_URL?.trim() ?? '';

const directory = join(import.meta.dir, '../fixtures/legacy-queue-messages');

const fixtures: LegacyQueueFixture[] = [];

for await (const file of new Bun.Glob('v*.json').scan(directory)) {
	fixtures.push(await Bun.file(join(directory, file)).json());
}

fixtures.sort((left, right) => left.version.localeCompare(right.version, 'en', { numeric: true }));

type Transport = 'lists' | 'streams';

type Label = keyof typeof LEGACY_QUEUE_IDENTITIES;

async function replay(transport: Transport, stored: string) {
	const keys = ['high', 'default', 'low'].map(
		(priority) => `strata:legacy-replay:${crypto.randomUUID()}:${priority}`,
	) as [string, string, string];

	const redis = new RedisClient(redisUrl);

	return withQueuePersistence(async ({ invoke }) => {
		const actors: ExecutionEnvelope['actor'][] = [];

		const handled: { payload: unknown; tenant: JobContext['tenant'] }[] = [];

		const services = createSystemQueueServices(
			(envelope, work, options) => {
				if (envelope.kind === 'job') {
					actors.push(envelope.actor);
				}

				return invoke(envelope, work, options);
			},
			{
				handoff: createQueueHandoff({ key: LEGACY_QUEUE_KEY, audience: LEGACY_QUEUE_AUDIENCE }),
				resolveTenant: async (id) => ({ id, slug: 'two-current' }),
			},
		);

		class LegacyReport extends Job<typeof LEGACY_QUEUE_PAYLOAD> {
			override async handle(payload: typeof LEGACY_QUEUE_PAYLOAD, context?: JobContext) {
				handled.push({ payload, tenant: context?.tenant });
			}
		}

		const registry = new JobRegistry();

		registry.register(LEGACY_QUEUE_JOB, () => new LegacyReport());

		const policy = { maxAttempts: 1, backoffMs: 0 };

		const worker =
			transport === 'lists'
				? new QueueWorker(redisUrl, services, registry, 0, keys, policy, 300)
				: new RedisStreamsWorker(redisUrl, services, registry, 0, keys, policy, 300);

		try {
			if (transport === 'lists') {
				await redis.send('LPUSH', [keys[1], stored]);
			} else {
				await redis.send('XADD', [streamQueueKey(keys[1]), '*', 'payload', stored]);
			}

			await worker.processNext();

			const pending =
				transport === 'lists'
					? await redis.llen(queueProcessingKey(keys[1]))
					: Number((await redis.send('XPENDING', [streamQueueKey(keys[1]), STREAM_GROUP]))[0] ?? 0);

			return {
				actors,
				handled,
				pending,
				failures: (await services.listRecent()).map((record) => record.exception),
			};
		} finally {
			worker.close();
			await redis.send('DEL', [
				...keys,
				...keys.map(queueProcessingKey),
				...keys.map(streamQueueKey),
			]);
			redis.close();
		}
	});
}

describe.skipIf(!redisUrl)('queue messages stored by released versions', () => {
	test('fixtures exist for at least one release', () => {
		expect(fixtures.length).toBeGreaterThan(0);
	});

	for (const fixture of fixtures) {
		for (const transport of ['lists', 'streams'] as const) {
			for (const label of Object.keys(LEGACY_QUEUE_IDENTITIES) as Label[]) {
				test(`${fixture.version} ${transport}: ${label} runs once on the current worker`, async () => {
					const stored = fixture[transport][label];

					expect(stored).toBeString();

					const result = await replay(transport, stored ?? '');

					const identity: { actor: ExecutionEnvelope['actor']; tenant?: { id: number } } =
						LEGACY_QUEUE_IDENTITIES[label];

					expect(result.failures).toEqual([]);
					expect(result.handled).toEqual([
						{
							payload: LEGACY_QUEUE_PAYLOAD,
							tenant: identity.tenant ? { id: identity.tenant.id, slug: 'two-current' } : undefined,
						},
					]);
					expect(result.actors).toEqual([identity.actor]);
					expect(result.pending).toBe(0);
				});
			}
		}
	}
});
