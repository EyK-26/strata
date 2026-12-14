import { expect, test } from 'bun:test';

import { failedJobRepository } from '@getstrata/core/queue/failedJobRepository';
import FailedJobService from '@getstrata/core/queue/failedJobService';

import { createQueuePersistenceFixture } from '../helpers/queuePersistence';

test('PostgreSQL stores and replays the declared JSON payload and failure timestamp', async () => {
	const fixture = await createQueuePersistenceFixture();

	try {
		await fixture.run(async (database) => {
			const repository = database.repository(failedJobRepository);

			const service = new FailedJobService(repository);

			const payload = { event: 'orders.created', nested: { message: 'Préparation', count: 3 } };

			const record = await service.recordFailure({
				jobName: 'owned-fixture',
				jobId: 'stable-logical-id',
				payload,
				exception: 'HTTP 503',
			});

			expect(record.payload).toEqual(payload);
			expect(record.failed_at).toBeInstanceOf(Date);
			const listed = await service.listRecent();

			expect(listed).toHaveLength(1);
			expect(listed[0]?.payload).toEqual(payload);
			const projected = await repository.findAll({
				select: [{ kind: 'column', table: 'failed_job', column: 'id' }],
			});

			expect(projected.map((row) => ({ keys: Object.keys(row).sort(), id: row.id }))).toEqual([
				{ keys: ['id'], id: record.id },
			]);
			const aliases = await repository.findAll({
				select: [
					{ kind: 'literalText', value: 'not JSON', as: 'payload' },
					{ kind: 'literalText', value: 'not a date', as: 'failed_at' },
				],
			});

			expect(JSON.stringify(aliases)).toBe(
				JSON.stringify([{ payload: 'not JSON', failed_at: 'not a date' }]),
			);
			await service.retry(record.id, async (recovered) => {
				expect(recovered.job_id).toBe('stable-logical-id');
				expect(recovered.payload).toEqual(payload);
				expect(await service.listRecent()).toHaveLength(1);
			});
			expect(await service.listRecent()).toEqual([]);
		});
	} finally {
		expect((await fixture.application.stop()).successful).toBe(true);
	}
});

test('a payload stored as a JSON string is read as the object it encodes', async () => {
	const fixture = await createQueuePersistenceFixture();

	try {
		await fixture.run(async (database) => {
			const payload = { event: 'orders.created', nested: { count: 3 } };

			// A writer that serialized the payload itself stored a JSONB string scalar.
			await database.execute({
				text: "INSERT INTO failed_job (job_name, payload, exception) VALUES ('string-payload', to_jsonb($1::text), 'HTTP 503')",
				params: [JSON.stringify(payload)],
			});

			const [listed] = await new FailedJobService(
				database.repository(failedJobRepository),
			).listRecent();

			expect(listed?.payload).toEqual(payload);
		});
	} finally {
		expect((await fixture.application.stop()).successful).toBe(true);
	}
});

test('concurrent writes for one delivery return the first row and reject suppressed inserts', async () => {
	const fixture = await createQueuePersistenceFixture();

	try {
		const failure = {
			jobName: 'race',
			deliveryKey: 'entry',
			payload: { ref: 42 },
			exception: 'first',
		};

		const rows = await Promise.all([
			fixture.services.recordFailure(failure),
			fixture.services.recordFailure({ ...failure, exception: 'second' }),
		]);

		expect(rows[0]).toEqual(rows[1]);
		expect(await fixture.services.listRecent()).toEqual([rows[0]]);
		await fixture.run(async (db) => {
			await db.execute({
				text: 'CREATE FUNCTION suppress() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NULL; END $$',
				params: [],
			});
			await db.execute({
				text: 'CREATE TRIGGER suppress BEFORE INSERT ON failed_job FOR EACH ROW EXECUTE FUNCTION suppress()',
				params: [],
			});
		});
		await expect(
			fixture.services.recordFailure({ ...failure, deliveryKey: 'next' }),
		).rejects.toThrow('Failure storage returned no recovery record');
	} finally {
		expect((await fixture.close()).successful).toBe(true);
	}
});
