import { afterEach, expect } from 'bun:test';

import { Job, type JobContext } from '@getstrata/core/queue';
import { createProductionQueue } from '@getstrata/core/queue/createAppQueue';
import { JobRegistry } from '@getstrata/core/queue/jobRegistry';
import { streamQueueKey } from '@getstrata/core/queue/redisQueue';
import { RedisClient } from 'bun';

import { redisTest } from '../helpers/infrastructure';
import { createQueuePersistenceFixture } from '../helpers/queuePersistence';

const cleanups: Array<() => Promise<unknown>> = [];

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) {
		await cleanup();
	}
});

const drivers = ['sync', 'redis'] as const;

/** Each driver's capabilities, and where a replayed job's logical ID can be read back. */
async function driver(kind: (typeof drivers)[number], registry: JobRegistry, seen: string[]) {
	const fixture = await createQueuePersistenceFixture();

	cleanups.push(() => fixture.close());

	if (kind === 'sync') {
		const queue = createProductionQueue('sync', { failedJobs: fixture.services, registry });

		cleanups.push(async () => queue.close());

		return { queue, fixture, identity: 'stored-identity', admitted: async () => seen };
	}

	const redisUrl = process.env.REDIS_URL ?? 'redis://127.0.0.1:6379';

	const prefix = `capabilities-${crypto.randomUUID()}`;

	const keys = [`${prefix}:high`, `${prefix}:default`, `${prefix}:low`] as const;

	const queue = createProductionQueue('redis', {
		redisUrl,
		failedJobs: fixture.services,
		registry,
		runtime: {
			queueKeys: keys,
			visibilityMs: 30_000,
			commandTimeoutMs: 5_000,
		},
	});

	const client = new RedisClient(redisUrl);

	cleanups.push(async () => {
		queue.close();
		await client.del(...keys.map((key) => streamQueueKey(key)));
		client.close();
	});

	return {
		queue,
		fixture,
		identity: `${streamQueueKey(keys[1])}/${crypto.randomUUID()}`,
		admitted: async () => {
			const entries = (await client.send('XRANGE', [streamQueueKey(keys[1]), '-', '+'])) as [
				string,
				string[],
			][];

			return entries.map(([, fields]) => String(JSON.parse(fields[1] ?? '{}').jobId));
		},
	};
}

for (const kind of drivers) {
	redisTest(
		`${kind} driver: failed-job replay keeps the stored identity and refuses another job`,
		async () => {
			const seen: string[] = [];

			class Recorded extends Job {
				static override readonly jobName = 'capabilities.recorded';

				async handle(_payload: object, context?: JobContext) {
					seen.push(context?.jobId ?? 'none');
				}
			}

			class Other extends Job {
				static override readonly jobName = 'capabilities.other';

				async handle() {}
			}

			const registry = new JobRegistry();

			registry.register(Recorded.jobName, () => new Recorded());
			registry.register(Other.jobName, () => new Other());
			const { queue, fixture, identity, admitted } = await driver(kind, registry, seen);

			// Only Streams has job IDs, deadlines and cancellation; no member of the record throws.
			expect(queue.capabilities.controller === undefined).toBe(kind === 'sync');
			const replayer = queue.capabilities.failedJobs;

			if (!replayer) {
				throw new Error(`The ${kind} driver must replay failed jobs.`);
			}

			const record = await fixture.services.recordFailure({
				jobName: Recorded.jobName,
				jobId: identity,
				payload: { id: 1 },
				exception: 'fixture failure',
			});

			await expect(
				replayer.retryFailedJob(registry.track(Other.jobName, new Other()), record),
			).rejects.toThrow('Replay job does not match the failed-job record.');
			expect(await admitted()).toEqual([]);

			expect(
				await replayer.retryFailedJob(registry.track(Recorded.jobName, new Recorded()), record),
			).toBe(true);
			expect(await admitted()).toEqual([identity]);
		},
	);
}
