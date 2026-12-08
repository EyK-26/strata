import { expect, spyOn, test } from 'bun:test';

import { AsyncQueue, createQueue, Job, SyncQueue } from '@getstrata/core/queue';

class RecordingJob extends Job<{ value: string }> {
	readonly seen: string[] = [];

	override async handle(payload: { value: string }): Promise<void> {
		this.seen.push(payload.value);
	}
}

test('createQueue selects the async driver only when asked for it', () => {
	expect(createQueue('async')).toBeInstanceOf(AsyncQueue);
	expect(createQueue('sync')).toBeInstanceOf(SyncQueue);
});

for (const driver of ['sync', 'async'] as const) {
	test(`${driver} queue refuses identity handoff without running the job`, async () => {
		const queue = createQueue(driver);

		const job = new RecordingJob();

		await expect(queue.dispatch(job, { value: 'x' }, { handoff: 'snapshot' })).rejects.toThrow(
			'Identity handoff requires an application queue.',
		);
		await queue.close?.();
		expect(job.seen).toEqual([]);
	});
}

test('async queue logs a failed job without failing the dispatcher or later jobs', async () => {
	const errors = spyOn(console, 'error').mockImplementation(() => {});

	try {
		const queue = new AsyncQueue();

		const failure = new Error('boom');

		class FailingJob extends Job {
			override async handle(): Promise<void> {
				throw failure;
			}
		}

		const after = new RecordingJob();

		await queue.dispatch(new FailingJob(), {});
		await queue.dispatch(after, { value: 'after' });
		await queue.close();

		expect(errors).toHaveBeenCalledWith('[AsyncQueue] Job failed:', failure);
		expect(after.seen).toEqual(['after']);
	} finally {
		errors.mockRestore();
	}
});
