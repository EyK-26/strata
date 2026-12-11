// A stored message whose jobId is whitespace passes admission, then fails before the job is
// constructed on every attempt: neither recorded, quarantined nor acknowledged.
import { RedisClient } from 'bun';

import { Job } from '/home/user/strata/src/core/queue/index';
import { JobRegistry } from '/home/user/strata/src/core/queue/jobRegistry';
import { admitQueueMessage } from '/home/user/strata/src/core/queue/jobRunner';
import { createRedisQueueQuarantine } from '/home/user/strata/src/core/queue/queueQuarantine';
import { createSystemQueueServices } from '/home/user/strata/src/core/queue/queueServices';
import { queueProcessingKey, QueueWorker } from '/home/user/strata/src/core/queue/redisQueue';
import {
	RedisStreamsWorker,
	STREAM_GROUP,
	streamQueueKey,
} from '/home/user/strata/src/core/queue/redisStreams';
import { withQueuePersistence } from '/home/user/strata/tests/helpers/queuePersistence';

const redisUrl = process.env.REDIS_URL ?? 'redis://localhost:6379';

const message = JSON.stringify({ name: 'report', payload: { n: 1 }, attempts: 0,  });

console.log('admission:', JSON.stringify(admitQueueMessage(message)));

for (const transport of ['lists', 'streams'] as const) {
	const prefix = `strata:audit:verify-tooling-queue:ctor:${crypto.randomUUID()}`;

	const keys: [string, string, string] = [`${prefix}:high`, `${prefix}:default`, `${prefix}:low`];

	const redis = new RedisClient(redisUrl);

	await withQueuePersistence(async ({ invoke }) => {
		const services = createSystemQueueServices(invoke);

		const registry = new JobRegistry();

		let handled = 0;

		class Report extends Job<{ n: number }> {
			override async handle() {
				handled++;
			}
		}

		registry.register('report', () => { if (handled < 0) return new Report(); throw new Error('job constructor failed'); });
		const policy = { maxAttempts: 3, backoffMs: 0 };

		const worker =
			transport === 'lists'
				? new QueueWorker(redisUrl, services, registry, 0, keys, policy, 200)
				: new RedisStreamsWorker(redisUrl, services, registry, 0, keys, policy, 200);

		const origError = console.error;

		const logged: string[] = [];

		console.error = (...args: unknown[]) => {
			logged.push(args.map((a) => (a instanceof Error ? a.message : String(a))).join(' '));
		};

		if (transport === 'lists') {
			await redis.send('LPUSH', [keys[1], message]);
		} else {
			await redis.send('XADD', [streamQueueKey(keys[1]), '*', 'payload', message]);
		}

		for (let pass = 0; pass < 4; pass++) {
			await worker.processNext();
			await Bun.sleep(300); // past the 200 ms lease: the next pass reclaims it
		}

		console.error = origError;

		const pending =
			transport === 'lists'
				? (await redis.llen(queueProcessingKey(keys[1]))) + (await redis.llen(keys[1]))
				: Number((await redis.send('XPENDING', [streamQueueKey(keys[1]), STREAM_GROUP]))[0]);

		const quarantine = createRedisQueueQuarantine({ redisUrl, transport, keys });

		console.log(transport, {
			handled,
			failedJobs: (await services.listRecent()).length,
			quarantined: (await quarantine.list()).length,
			stillPending: pending,
			logged,
		});
		quarantine.close();
		worker.close();
	});

	await redis.send('DEL', [
		...keys,
		...keys.map(queueProcessingKey),
		...keys.map((k) => `${k}:invalid`),
		...keys.map(streamQueueKey),
	]);
	redis.close();
}
