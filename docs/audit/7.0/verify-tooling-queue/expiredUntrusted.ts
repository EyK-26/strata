// Streams: a message whose deadline has already passed (or that is cancelled) is recorded as a
// failed job before its handoff is verified, so an untrusted message lands in failed_job.
import { RedisClient } from 'bun';

import { Job } from '/home/user/strata/src/core/queue/index';
import { JobRegistry } from '/home/user/strata/src/core/queue/jobRegistry';
import { createQueueHandoff } from '/home/user/strata/src/core/queue/queueHandoff';
import { createRedisQueueQuarantine } from '/home/user/strata/src/core/queue/queueQuarantine';
import { createSystemQueueServices } from '/home/user/strata/src/core/queue/queueServices';
import { RedisStreamsWorker, streamQueueKey } from '/home/user/strata/src/core/queue/redisStreams';
import { withQueuePersistence } from '/home/user/strata/tests/helpers/queuePersistence';

const redisUrl = process.env.REDIS_URL ?? 'redis://localhost:6379';

const handoff = createQueueHandoff({ key: new Uint8Array(32).fill(41), audience: 'audit' });

const foreign = createQueueHandoff({ key: new Uint8Array(32).fill(9), audience: 'audit' });

const cases = {
	'handoff from another key, deadline passed': {
		name: 'report',
		payload: { n: 1 },
		handoff: foreign.seal('report', { n: 1 }, { actor: { kind: 'system', policy: 'x' } }),
		deadlineAtMs: 1,
	},
	'unsigned where handoffs are required, deadline passed': {
		name: 'report',
		payload: { n: 1 },
		deadlineAtMs: 1,
	},
	'handoff from another key, no deadline (control)': {
		name: 'report',
		payload: { n: 1 },
		handoff: foreign.seal('report', { n: 1 }, { actor: { kind: 'system', policy: 'x' } }),
	},
};

for (const [label, envelope] of Object.entries(cases)) {
	const prefix = `strata:audit:verify-tooling-queue:expired:${crypto.randomUUID()}`;

	const keys: [string, string, string] = [`${prefix}:high`, `${prefix}:default`, `${prefix}:low`];

	const redis = new RedisClient(redisUrl);

	await withQueuePersistence(async ({ invoke }) => {
		const services = createSystemQueueServices(invoke, { handoff });

		const registry = new JobRegistry();

		class Report extends Job<{ n: number }> {
			override async handle() {}
		}

		registry.register('report', () => new Report());

		const worker = new RedisStreamsWorker(
			redisUrl,
			services,
			registry,
			0,
			keys,
			{ maxAttempts: 3, backoffMs: 0 },
			200,
		);

		const origError = console.error;

		console.error = () => {};
		await redis.send('XADD', [streamQueueKey(keys[1]), '*', 'payload', JSON.stringify(envelope)]);
		await worker.processNext();
		console.error = origError;

		const quarantine = createRedisQueueQuarantine({ redisUrl, transport: 'streams', keys });

		const rows = await services.listRecent();

		let retry = 'n/a';

		if (rows[0]) {
			try {
				await services.retry(rows[0].id, async () => {});
				retry = 'ok';
			} catch (error) {
				retry = `rejected: ${(error as Error).message}`;
			}
		}

		console.log(label, {
			failedJobs: rows.map((r) => r.exception),
			quarantined: (await quarantine.list()).map((m) => m.reason),
			retry,
		});
		quarantine.close();
		worker.close();
	});

	await redis.send('DEL', [...keys.map(streamQueueKey), ...keys.map((k) => `${k}:stream:invalid`)]);
	redis.close();
}
