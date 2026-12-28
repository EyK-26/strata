import { expect, spyOn, test } from 'bun:test';

import {
	type QueueCommandApplication,
	queueFailedCommand,
	queueRetryCommand,
} from '#cli/queueFailed';
import { Job } from '#core/queue/index';
import { JobRegistry } from '#core/queue/jobRegistry';

import { failedJobTable } from '../../src/core/queue/failedJobTable';
import { createQueuePersistenceFixture } from '../helpers/queuePersistence';

const firstId = '9007199254740992';

const secondId = '9007199254740993';

test('BIGSERIAL recovery rows retain adjacent identities and native TIMESTAMPTZ values', async () => {
	const fixture = await createQueuePersistenceFixture();

	const output: string[] = [];

	const log = spyOn(console, 'log').mockImplementation((value) => {
		output.push(String(value));
	});

	try {
		await fixture.run((database) =>
			database.execute({
				text: `ALTER SEQUENCE failed_job_id_seq RESTART WITH ${firstId}`,
				params: [],
			}),
		);
		const first = await fixture.services.recordFailure({
			jobName: 'large.first',
			jobId: 'large-first',
			payload: { marker: 'first' },
			exception: 'failed',
		});

		const second = await fixture.services.recordFailure({
			jobName: 'large.second',
			jobId: 'large-second',
			payload: { marker: 'second' },
			exception: 'failed',
		});

		expect(first.id).toBe(firstId);
		expect(second.id).toBe(secondId);
		expect(first.failed_at).toBeInstanceOf(Date);
		expect(Number.isFinite(first.failed_at.getTime())).toBe(true);
		await fixture.run(async (database) => {
			const table = () => database.table(failedJobTable);

			const [raw] = await database.execute<{ id: string; failed_at: Date; type: string }>({
				text: 'SELECT id,failed_at,pg_typeof(failed_at)::text AS type FROM failed_job WHERE id=$1',
				params: [firstId],
			});

			expect(raw?.id).toBe(firstId);
			expect(raw?.type).toBe('timestamp with time zone');
			expect(raw?.failed_at).toBeInstanceOf(Date);
			expect((await table().findById(firstId))?.payload).toEqual({ marker: 'first' });
			expect((await table().updateById(secondId, { exception: 'updated' }))?.id).toBe(secondId);
			expect(
				(
					await table()
						.withOptions({ orderBy: { id: 'ASC' } })
						.select(['id'])
						.get()
				).map((row) => row.id),
			).toEqual([firstId, secondId]);
		});
		let admitted = 0;

		await expect(
			fixture.services.retry(Number(firstId), async () => {
				admitted++;
			}),
		).rejects.toThrow('positive safe integer');
		expect(admitted).toBe(0);
		await expect(
			fixture.services.retry(firstId, async (row) => {
				expect(row.id).toBe(firstId);
				throw new Error('admission unavailable');
			}),
		).rejects.toThrow('admission unavailable');
		expect((await fixture.services.listRecent()).map((row) => row.id).sort()).toEqual([
			firstId,
			secondId,
		]);
		await fixture.services.retry(firstId, async (row) => {
			expect(row.id).toBe(firstId);
			expect(row.payload).toEqual({ marker: 'first' });
			expect(await fixture.services.listRecent()).toHaveLength(2);
		});
		expect((await fixture.services.listRecent()).map((row) => row.id)).toEqual([secondId]);
		const maximum = '9223372036854775807';

		const boundary = await fixture.run((database) =>
			database.table(failedJobTable).create({
				id: maximum,
				job_name: 'large.maximum',
				job_id: 'large-maximum',
				payload: {},
				exception: 'failed',
				failed_at: new Date(),
			}),
		);

		expect(boundary.id).toBe(maximum);
		await fixture.services.delete(boundary.id);
		expect((await fixture.services.listRecent()).map((row) => row.id)).toEqual([secondId]);
		const boot = async (): Promise<QueueCommandApplication> => ({
			application: fixture.application,
			invoke: fixture.invoke,
			queueServices: fixture.services,
			queueCapabilities: { failedJobs: undefined },
			registry: new JobRegistry(),
		});

		await queueFailedCommand(boot, undefined, { json: true });
		expect(JSON.parse(output.join(''))).toEqual([
			{
				id: secondId,
				job: 'large.second',
				failedAt: second.failed_at.toISOString(),
				jobId: 'large-second',
				reason: 'See worker diagnostics',
			},
		]);
	} finally {
		log.mockRestore();
		expect((await fixture.close()).successful).toBe(true);
	}
});

test('CLI retries the exact BIGINT row, admits its logical identity and retains its neighbor', async () => {
	const fixture = await createQueuePersistenceFixture();

	const registry = new JobRegistry();

	const output: string[] = [];

	const log = spyOn(console, 'log').mockImplementation((value) => {
		output.push(String(value));
	});

	class Replay extends Job {
		async handle() {
			throw new Error('Replay must enqueue rather than execute inline');
		}
	}

	registry.register('large.replay', () => new Replay());

	try {
		await fixture.run((database) =>
			database.execute({
				text: `ALTER SEQUENCE failed_job_id_seq RESTART WITH ${firstId}`,
				params: [],
			}),
		);
		for (const marker of ['first', 'second']) {
			await fixture.services.recordFailure({
				jobName: 'large.replay',
				jobId: `logical-${marker}`,
				payload: { marker },
				exception: 'failed',
			});
		}

		let replays = 0;

		await queueRetryCommand(
			secondId,
			async (): Promise<QueueCommandApplication> => ({
				application: fixture.application,
				invoke: fixture.invoke,
				registry,
				queueServices: {
					...fixture.services,
					retry: async (id, admit) => {
						expect(id).toBe(secondId);
						const result = await fixture.services.retry(id, admit);

						expect((await fixture.services.listRecent()).map((row) => row.id)).toEqual([firstId]);

						return result;
					},
				},
				queueCapabilities: {
					failedJobs: {
						retryFailedJob: async (_job, record) => {
							expect<unknown>(record.payload).toEqual({ marker: 'second' });
							expect(record.job_id).toBe('logical-second');
							expect(await fixture.services.listRecent()).toHaveLength(2);
							replays++;

							return true;
						},
					},
				},
			}),
			undefined,
		);
		expect(replays).toBe(1);
		expect(output).toEqual([`Enqueued failed job #${secondId}.`]);
	} finally {
		log.mockRestore();
		expect((await fixture.close()).successful).toBe(true);
	}
});
