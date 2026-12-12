import { expect, test } from 'bun:test';

import { createQueue, Job, SyncQueue } from '@getstrata/core/queue';

class RecordingJob extends Job<{ value: string }> {
	readonly seen: string[] = [];

	override async handle(payload: { value: string }): Promise<void> {
		this.seen.push(payload.value);
	}
}

test('createQueue selects sync and rejects unsupported drivers for JavaScript callers', () => {
	expect(createQueue('sync')).toBeInstanceOf(SyncQueue);
	for (const driver of ['async', 'redis', '', undefined, null]) {
		expect(() => createQueue(driver as never)).toThrow('expected sync');
	}
});

for (const driver of ['sync'] as const) {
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

test('sync queue propagates a failed job and permits later jobs', async () => {
	const queue = new SyncQueue();

	const failure = new Error('boom');

	class FailingJob extends Job {
		override async handle(): Promise<void> {
			throw failure;
		}
	}

	const after = new RecordingJob();

	await expect(queue.dispatch(new FailingJob(), {})).rejects.toBe(failure);
	await queue.dispatch(after, { value: 'after' });
	expect(after.seen).toEqual(['after']);
});
