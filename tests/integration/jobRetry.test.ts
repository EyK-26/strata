import { describe, expect, mock, test } from 'bun:test';

import type { Job } from '#core/queue/index';
import { JobRegistry } from '#core/queue/jobRegistry';
import { ResilientQueue } from '#core/queue/resilientQueue';

import { overrideQueueRecorder, withQueuePersistence } from '../helpers/queuePersistence';

type Failure = { jobName: string; payload: unknown; exception: string };

const NAME = 'test.job';

/** Dispatches a job to an inline queue and returns the failures it recorded. */
async function dispatched(job: Partial<Job> & Pick<Job, 'handle'>, payload = {}) {
	const failures: Failure[] = [];

	await withQueuePersistence(async (persistence) => {
		const registry = new JobRegistry();

		registry.register(NAME, () => job as Job);

		const services = overrideQueueRecorder(persistence, {
			async recordFailure(input) {
				failures.push(input);

				return { id: failures.length };
			},
		});

		await new ResilientQueue(services, registry).dispatch(
			registry.track(NAME, job as Job),
			payload,
		);
	});

	return failures;
}

describe('queue job retries', () => {
	test('a job that succeeds runs once and records no failure', async () => {
		const handle = mock(async () => {});

		expect(await dispatched({ handle })).toEqual([]);
		expect(handle).toHaveBeenCalledTimes(1);
	});

	test('a failing job retries up to maxAttempts before it is recorded, once', async () => {
		const handle = mock(async () => {
			throw new Error('boom');
		});

		const failures = await dispatched({ maxAttempts: 3, handle }, { id: 7 });

		expect(handle).toHaveBeenCalledTimes(3);
		expect(failures).toMatchObject([
			{
				jobName: NAME,
				payload: { id: 7 },
				exception: expect.stringContaining('Error: boom\n    at'),
			},
		]);
	});

	test('a job that recovers on a retry does not record a failure', async () => {
		let calls = 0;

		const failures = await dispatched({
			maxAttempts: 3,
			async handle() {
				if (++calls < 2) {
					throw new Error('transient');
				}
			},
		});

		expect(calls).toBe(2);
		expect(failures).toEqual([]);
	});

	test('a single-attempt job records the failure immediately', async () => {
		const handle = mock(async () => {
			throw new Error('nope');
		});

		expect(await dispatched({ maxAttempts: 1, handle })).toHaveLength(1);
		expect(handle).toHaveBeenCalledTimes(1);
	});
});
