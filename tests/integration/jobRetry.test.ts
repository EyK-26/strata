import { describe, expect, mock, test } from 'bun:test';

import { JobRegistry } from '#core/queue/jobRegistry';

const jobRegistry = new JobRegistry();

import { runQueueJob } from '#core/queue/jobRunner';

import { overrideQueueRecorder, withQueuePersistence } from '../helpers/queuePersistence';

function recordingFailedJobs() {
	const failures: Array<{ jobName: string }> = [];

	return {
		failures,
		service: {
			recordFailure: async (input: { jobName: string }) => {
				failures.push(input);
			},
		},
	};
}

function queueTest(name: string, work: Parameters<typeof withQueuePersistence>[0]) {
	test(name, () => withQueuePersistence(work));
}

describe('queue job retries', () => {
	queueTest('a job that succeeds runs once and records no failure', async (persistence) => {
		const handle = mock(async () => {});

		jobRegistry.register('test.ok', () => ({ handle }));
		const { service, failures } = recordingFailedJobs();

		await runQueueJob(
			{ name: 'test.ok', payload: {}, jobId: 'test.ok-job', attempts: 0 },
			overrideQueueRecorder(persistence, service),
			jobRegistry,
		);

		expect(handle).toHaveBeenCalledTimes(1);
		expect(failures).toEqual([]);
	});

	queueTest('a failing job retries up to maxAttempts before giving up', async (persistence) => {
		let calls = 0;

		jobRegistry.register('test.always-fails', () => ({
			maxAttempts: 3,
			backoffMs: 0,
			handle: async () => {
				calls += 1;
				throw new Error('boom');
			},
		}));
		const { service, failures } = recordingFailedJobs();

		await expect(
			runQueueJob(
				{ name: 'test.always-fails', payload: {}, jobId: 'test.always-fails-job', attempts: 0 },
				overrideQueueRecorder(persistence, service),
				jobRegistry,
			),
		).rejects.toThrow('boom');

		expect(calls).toBe(3);
		expect(failures).toHaveLength(1);
		expect(failures[0]?.jobName).toBe('test.always-fails');
	});

	queueTest('a job that recovers on a retry does not record a failure', async (persistence) => {
		let calls = 0;

		jobRegistry.register('test.recovers', () => ({
			maxAttempts: 3,
			backoffMs: 0,
			handle: async () => {
				calls += 1;

				if (calls < 2) {
					throw new Error('transient');
				}
			},
		}));
		const { service, failures } = recordingFailedJobs();

		await runQueueJob(
			{ name: 'test.recovers', payload: {}, jobId: 'test.recovers-job', attempts: 0 },
			overrideQueueRecorder(persistence, service),
			jobRegistry,
		);

		expect(calls).toBe(2);
		expect(failures).toEqual([]);
	});

	queueTest('a single-attempt job records the failure immediately', async (persistence) => {
		jobRegistry.register('test.single', () => ({
			maxAttempts: 1,
			backoffMs: 0,
			handle: async () => {
				throw new Error('nope');
			},
		}));
		const { service, failures } = recordingFailedJobs();

		await expect(
			runQueueJob(
				{ name: 'test.single', payload: {}, jobId: 'test.single-job', attempts: 0 },
				overrideQueueRecorder(persistence, service),
				jobRegistry,
			),
		).rejects.toThrow('nope');

		expect(failures).toHaveLength(1);
	});

	queueTest('the recorded failure carries the payload and a stack', async (persistence) => {
		jobRegistry.register('test.payload', () => ({
			maxAttempts: 1,
			backoffMs: 0,
			handle: async () => {
				throw new Error('with-stack');
			},
		}));
		const captured: Array<Record<string, unknown>> = [];

		const service = {
			recordFailure: async (input: Record<string, unknown>) => {
				captured.push(input);
			},
		};

		await expect(
			runQueueJob(
				{ name: 'test.payload', payload: { id: 7 }, jobId: 'test.payload-job', attempts: 0 },
				overrideQueueRecorder(persistence, service),
				jobRegistry,
			),
		).rejects.toThrow();

		expect(captured[0]?.payload).toEqual({ id: 7 });
		expect(String(captured[0]?.exception)).toContain('with-stack');
	});

	queueTest('an unknown job name throws rather than silently passing', async (persistence) => {
		const { service } = recordingFailedJobs();

		await expect(
			runQueueJob(
				{ name: 'test.does-not-exist', payload: {}, jobId: 'test.does-not-exist-job', attempts: 0 },
				overrideQueueRecorder(persistence, service),
				jobRegistry,
			),
		).rejects.toThrow(/Unknown job/);
	});
});
