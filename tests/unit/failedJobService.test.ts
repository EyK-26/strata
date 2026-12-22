import { describe, expect, test } from 'bun:test';

import type { DatabaseSession } from '@getstrata/core/database/session';
import { FailedJobService } from '@getstrata/core/queue/failedJobService';
import type { FailedJobRecord } from '@getstrata/core/queue/types';

function createTableStub(initial: FailedJobRecord[] = []) {
	const records = [...initial];

	return {
		limit() {
			return this;
		},
		orderBy() {
			return this;
		},
		create: async (input: Omit<FailedJobRecord, 'id'>) => {
			const record: FailedJobRecord = {
				id: records.length + 1,
				...input,
			};

			records.push(record);

			return record;
		},
		get: async () => [...records],
		findById: async (id: number) => records.find((entry) => entry.id === id) ?? null,
		deleteById: async (id: number) => {
			const index = records.findIndex((entry) => entry.id === id);

			if (index === -1) {
				return false;
			}

			records.splice(index, 1);

			return true;
		},
	};
}

function stubSession(table: object): DatabaseSession {
	return { table: () => table, dialect: { timestampValue: (date: Date) => date } } as never;
}

describe('FailedJobService', () => {
	test('records failures with timestamps', async () => {
		const service = new FailedJobService(stubSession(createTableStub()));

		const record = await service.recordFailure({
			jobName: 'webhooks.dispatch',
			jobId: 'logical-id',
			payload: { id: 1 },
			exception: 'boom',
		});

		expect(record.job_name).toBe('webhooks.dispatch');
		expect(record.job_id).toBe('logical-id');
		expect(record.failed_at).toBeInstanceOf(Date);
	});

	test('lists recent failures in descending order', async () => {
		const service = new FailedJobService(
			stubSession(
				createTableStub([
					{
						id: 1,
						job_name: 'older',
						job_id: 'older-1',
						payload: {},
						exception: 'boom',
						failed_at: new Date('2026-01-01T00:00:00.000Z'),
					},
				]),
			),
		);

		const listed = await service.listRecent(10);

		expect(listed).toHaveLength(1);
		expect(listed[0]?.job_name).toBe('older');
	});

	test('retry removes the failed job only after admission succeeds', async () => {
		const table = createTableStub([
			{
				id: 4,
				job_name: 'test.retry',
				job_id: 'test.retry-1',
				payload: { marker: 'x' },
				exception: 'boom',
				failed_at: new Date(),
			},
		]);

		const service = new FailedJobService(stubSession(table));

		let admitted = false;

		const retried = await service.retry(4, async (record) => {
			expect(record.id).toBe(4);
			expect(await table.get()).toHaveLength(1);
			admitted = true;
		});

		expect(admitted).toBe(true);
		expect(retried.job_name).toBe('test.retry');
		expect(await table.get()).toEqual([]);
	});

	test('failed admission and unknown handlers retain recovery records', async () => {
		const table = createTableStub([
			{
				id: 5,
				job_name: 'retained',
				job_id: 'retained-1',
				payload: {},
				exception: 'boom',
				failed_at: new Date(),
			},
		]);

		const service = new FailedJobService(stubSession(table));

		for (const reason of ['Redis unavailable', 'Unknown job']) {
			await expect(
				service.retry(5, async () => {
					throw new Error(reason);
				}),
			).rejects.toThrow(reason);
			expect(await table.get()).toHaveLength(1);
		}
	});

	test('recovery-record deletion failure happens after admission and leaves replay available', async () => {
		const table = createTableStub([
			{
				id: 6,
				job_name: 'retained',
				job_id: 'retained-1',
				payload: {},
				exception: 'boom',
				failed_at: new Date(),
			},
		]);

		let admitted = 0;

		const service = new FailedJobService(
			stubSession({
				...table,
				deleteById: async () => {
					expect(admitted).toBe(1);
					throw new Error('SQL unavailable');
				},
			}),
		);

		await expect(
			service.retry(6, async () => {
				admitted++;
			}),
		).rejects.toThrow('SQL unavailable');
		expect(await table.get()).toHaveLength(1);
	});

	test('missing admission callbacks refuse legacy destructive retries', async () => {
		const service = new FailedJobService(stubSession(createTableStub()));

		// @ts-expect-error Legacy one-argument retry must fail closed for JavaScript callers too.
		await expect(service.retry(1)).rejects.toThrow('requires an admission callback');
	});

	test('flush deletes all failed jobs', async () => {
		const table = createTableStub([
			{
				id: 1,
				job_name: 'one',
				job_id: 'one-1',
				payload: {},
				exception: 'boom',
				failed_at: new Date(),
			},
			{
				id: 2,
				job_name: 'two',
				job_id: 'two-1',
				payload: {},
				exception: 'boom',
				failed_at: new Date(),
			},
		]);

		const service = new FailedJobService(stubSession(table));

		expect(await service.flush()).toBe(2);
		expect(await table.get()).toEqual([]);
	});

	test('delete removes a failed job by id', async () => {
		const table = createTableStub([
			{
				id: 3,
				job_name: 'delete.me',
				job_id: 'delete.me-1',
				payload: {},
				exception: 'boom',
				failed_at: new Date(),
			},
		]);

		const service = new FailedJobService(stubSession(table));

		await service.delete(3);
		expect(await table.get()).toEqual([]);
	});

	test('flush skips jobs that cannot be deleted', async () => {
		const table = {
			get: async () => [
				{
					id: 1,
					job_name: 'one',
					job_id: 'one-1',
					payload: {},
					exception: 'boom',
					failed_at: new Date(),
				},
			],
			deleteById: async () => false,
		};

		const service = new FailedJobService(stubSession(table));

		expect(await service.flush()).toBe(0);
	});
});
