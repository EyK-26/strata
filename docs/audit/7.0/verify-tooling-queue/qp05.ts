// QP-05: a failed row written by the list worker carries a bare UUID job_id. After the documented
// move to Streams, queue:retry (RedisStreamsQueue.replay) rejects it. Also: a list-dispatched
// entry converted with migrateLegacyQueueToStreams keeps its bare UUID, so its Streams failure
// row is equally unreplayable.
import { RedisClient } from 'bun';

import { queueRetryCommand } from '/home/user/strata/packages/strata-cli/src/queueFailed';
import { Job } from '/home/user/strata/src/core/queue/index';
import { JobRegistry } from '/home/user/strata/src/core/queue/jobRegistry';
import { createSystemQueueServices } from '/home/user/strata/src/core/queue/queueServices';
import { queueProcessingKey, QueueWorker, RedisQueue } from '/home/user/strata/src/core/queue/redisQueue';
import {
	migrateLegacyQueueToStreams,
	RedisStreamsQueue,
	RedisStreamsWorker,
	streamQueueKey,
} from '/home/user/strata/src/core/queue/redisStreams';
import { withQueuePersistence } from '/home/user/strata/tests/helpers/queuePersistence';

const redisUrl = process.env.REDIS_URL ?? 'redis://localhost:6379';
const prefix = `strata:audit:verify-tooling-queue:qp05:${crypto.randomUUID()}`;
const keys: [string, string, string] = [`${prefix}:high`, `${prefix}:default`, `${prefix}:low`];
const redis = new RedisClient(redisUrl);

await withQueuePersistence(async ({ invoke }) => {
	const services = createSystemQueueServices(invoke);
	const registry = new JobRegistry();
	class Report extends Job<{ n: number }> {
		static override readonly jobName = 'report';
		override async handle() {
			throw new Error('fails');
		}
	}
	registry.register('report', () => new Report());
	const policy = { maxAttempts: 1, backoffMs: 0 };
	const err = console.error;
	console.error = () => {};

	// 1. list transport: dispatch + fail -> failed_job row
	const listQueue = new RedisQueue(redisUrl, registry, keys);
	await listQueue.dispatch(new Report(), { n: 1 });
	const listWorker = new QueueWorker(redisUrl, services, registry, 0, keys, policy, 5000);
	await listWorker.processNext();
	listWorker.close();
	// 2. list-dispatched entry left in the list, then converted to Streams
	await listQueue.dispatch(new Report(), { n: 2 });
	listQueue.close();
	const conv = new RedisClient(redisUrl);
	await migrateLegacyQueueToStreams(conv, { maintenance: true, queueKeys: keys });
	conv.close();
	const streamsWorker = new RedisStreamsWorker(redisUrl, services, registry, 0, keys, policy, 5000);
	await streamsWorker.processNext();
	streamsWorker.close();
	console.error = err;

	const rows = await services.listRecent();
	console.log('rows:', rows.map((r) => ({ id: r.id, job_id: r.job_id, payload: r.payload })));

	// 3. retry each through the Streams queue (as after activation)
	const streams = new RedisStreamsQueue(redisUrl, registry, keys);
	for (const row of rows) {
		try {
			await queueRetryCommand(String(row.id), () => ({
				application: { stop: async () => ({ successful: true, errors: [] }) } as never,
				invoke,
				queueServices: services,
				queue: streams,
				registry,
			}));
			console.log(`retry #${row.id}: ok`);
		} catch (error) {
			console.log(`retry #${row.id}: rejected: ${(error as Error).message}`);
		}
	}
	streams.close();
	console.log('rows after:', (await services.listRecent()).length);
});

await redis.send('DEL', [
	...keys,
	...keys.map(queueProcessingKey),
	...keys.map((k) => `${k}:invalid`),
	...keys.map(streamQueueKey),
	...keys.map((k) => `${k}:stream:retries`),
	...keys.map((k) => `${k}:lease`),
]);
const left = await redis.send('KEYS', [`${prefix}*`]);
console.log('leftover keys:', left);
redis.close();
