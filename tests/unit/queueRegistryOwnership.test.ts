import { expect, test } from 'bun:test';

import { registerJobs } from '#bootstrap/queue/defaultJobs';
import { Job } from '#core/queue/index';
import { parseQueueJobEnvelope, serializeQueueJobEnvelope } from '#core/queue/jobEnvelope';
import { JobRegistry } from '#core/queue/jobRegistry';
import { runQueueAttempt } from '#core/queue/jobRunner';
import type { QueueServices } from '#core/queue/queueServices';
import { ResilientQueue } from '#core/queue/resilientQueue';

import { failedJobRecord } from '../helpers/failedJobRecord';

const admitted: Pick<QueueServices, 'runAttempt' | 'recordFailure' | 'recordRetryFailure'> = {
	runAttempt: (_envelope, context, work) => work(context),
	recordFailure: async () => {
		throw new Error('Unexpected business failure');
	},
	recordRetryFailure: async () => {
		throw new Error('Unexpected retry failure');
	},
};

test("same job name keeps each application's discovered factory and queue execution", async () => {
	const a = new JobRegistry(),
		b = new JobRegistry();

	const seen: string[] = [];

	let createdA = 0,
		createdB = 0;

	class OwnedJob extends Job {
		static override readonly jobName = 'same-name';
		constructor(private readonly owner: string) {
			super();
		}
		async handle() {
			seen.push(this.owner);
		}
	}

	registerJobs(a, [
		{
			name: 'same-name',
			create: () => {
				createdA++;

				return new OwnedJob('A');
			},
		},
	]);
	registerJobs(b, [
		{
			name: 'same-name',
			create: () => {
				createdB++;

				return new OwnedJob('B');
			},
		},
	]);
	expect(createdA + createdB).toBe(0);
	const queueA = new ResilientQueue(admitted, a);

	const queueB = new ResilientQueue(admitted, b);

	try {
		await queueA.dispatch(new OwnedJob('producer'), {});
		await queueB.dispatch(new OwnedJob('producer'), {});
		await queueA.dispatch(new OwnedJob('producer'), {});
		expect(seen).toEqual(['A', 'B', 'A']);
		expect([createdA, createdB]).toEqual([2, 1]);
	} finally {
		await queueA.close();
		await queueB.close();
	}
});

test('validation never invokes factories; admitted execution creates exactly once', async () => {
	const registry = new JobRegistry();

	let created = 0,
		handled = 0;

	registry.register('owned', () => {
		created++;

		return {
			handle: async () => {
				handled++;
			},
		};
	});
	const stored = { name: 'owned', jobId: 'owned-1', attempts: 0, payload: {} };

	for (const extra of [{ attempts: -1 }, { payload: [] }, { unknown: 'yes' }]) {
		expect(parseQueueJobEnvelope(serializeQueueJobEnvelope({ ...stored, ...extra }))).toBeNull();
	}

	const envelope = parseQueueJobEnvelope(serializeQueueJobEnvelope(stored));

	expect(envelope).not.toBeNull();

	if (!envelope) {
		throw new Error('Valid envelope was refused');
	}

	expect(created).toBe(0);
	const denied = {
		...admitted,
		runAttempt: async () => {
			throw new Error('Admission refused');
		},
	};

	const retryPolicy = { maxAttempts: 1, backoffMs: 0 };

	await expect(runQueueAttempt(envelope, denied, registry, { retryPolicy })).rejects.toThrow(
		'Admission refused',
	);
	expect(created).toBe(0);
	const controller = new AbortController();

	controller.abort(new Error('Cancelled before admission'));
	await expect(
		runQueueAttempt(envelope, admitted, registry, { retryPolicy, signal: controller.signal }),
	).rejects.toThrow('Cancelled before admission');
	expect(created).toBe(0);
	await runQueueAttempt(envelope, admitted, registry, { retryPolicy });
	expect([created, handled]).toEqual([1, 1]);
});

test('a queue tries a job as often as it was told to, whatever the process environment says', async () => {
	const registry = new JobRegistry();

	let attempts = 0;

	class Retry extends Job {
		static override readonly jobName = 'owned-retry';
		async handle() {
			attempts++;

			if (attempts < 3) {
				throw new Error('transient');
			}
		}
	}

	registry.register(Retry.jobName, () => new Retry());
	const queue = new ResilientQueue(admitted, registry, { maxAttempts: 3, backoffMs: 0 });

	const previous = process.env.QUEUE_MAX_ATTEMPTS;

	process.env.QUEUE_MAX_ATTEMPTS = '1';
	try {
		await queue.dispatch(new Retry(), {});
		expect(attempts).toBe(3);
	} finally {
		if (previous === undefined) {
			delete process.env.QUEUE_MAX_ATTEMPTS;
		} else {
			process.env.QUEUE_MAX_ATTEMPTS = previous;
		}

		await queue.close();
	}
});

test('built-in producer names resolve only through an explicitly registered owner', async () => {
	const { registerDefaultJobs } = await import('#bootstrap/queue/defaultJobs');

	const { InvalidateCacheTagsJob } = await import('#core/jobs/invalidateCacheTagsJob');

	const owned = new JobRegistry(),
		empty = new JobRegistry();

	registerDefaultJobs(owned);
	const job = new InvalidateCacheTagsJob();

	expect(owned.resolveName(job)).toBe('cache.invalidate-tags');
	expect(empty.resolveName(job)).toBeUndefined();
});

test('dispatch and replay refuse unregistered jobs and missing replay identities before execution', async () => {
	const registry = new JobRegistry();

	let handled = 0;

	class Registered extends Job {
		static override readonly jobName = 'admission-registered';
		async handle() {
			handled++;
		}
	}

	class Unregistered extends Job {
		static override readonly jobName = 'admission-unregistered';
		async handle() {
			handled++;
		}
	}

	registry.register(Registered.jobName, () => new Registered());
	const queue = new ResilientQueue(admitted, registry, { maxAttempts: 1, backoffMs: 0 });

	try {
		await expect(queue.dispatch(new Unregistered(), {})).rejects.toThrow(
			'Job is not registered with the queue worker registry.',
		);
		await expect(
			queue.retryFailedJob(
				new Unregistered(),
				failedJobRecord({ job_name: Unregistered.jobName, job_id: 'failed-1' }),
			),
		).rejects.toThrow('Replay job does not match the failed-job record.');
		const failed = failedJobRecord({ job_name: Registered.jobName, job_id: 'failed-2' });

		await expect(queue.retryFailedJob(new Registered(), { ...failed, job_id: '' })).rejects.toThrow(
			'Queue envelope requires a job name, a job id',
		);

		expect(handled).toBe(0);
		expect(await queue.retryFailedJob(new Registered(), failed)).toBe(true);
		expect(handled).toBe(1);
	} finally {
		await queue.close();
	}
});
