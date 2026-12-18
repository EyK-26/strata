import { expect, test } from 'bun:test';

import { failedJobRepository } from '@getstrata/core/queue/failedJobRepository';
import FailedJobService from '@getstrata/core/queue/failedJobService';
import { createQueueHandoff } from '@getstrata/core/queue/queueHandoff';

import { compileStarterFeatures } from '../../../packages/strata-starter/src/featurePlan';
import { defaultLayers } from '../../../packages/strata-starter/src/presets';
import {
	renderRollbackTs,
	renderStarterSchemaMigration,
} from '../../../packages/strata-starter/src/renderMigrations';
import { createIsolatedPostgres } from '../../helpers/isolatedPostgres';
import { createNativePersistenceApplication } from '../../helpers/nativePersistenceApplication';

function failedJobSchema(): string {
	const source = renderStarterSchemaMigration(compileStarterFeatures(defaultLayers()));

	const statement = [...source.matchAll(/await db\.unsafe\(("(?:\\.|[^"\\])*")\);/g)]
		.map((match) => JSON.parse(match[1] ?? '""') as string)
		.find((sql) => sql.startsWith('CREATE TABLE IF NOT EXISTS failed_job'));

	if (!statement) {
		throw new Error('Generated migration omitted the failed-job table');
	}

	return statement;
}

test('generated queue schema declares nullable text handoff alongside its JSONB payload', () => {
	const statement = failedJobSchema();

	expect(statement).toMatch(/\n\s+job_id TEXT NOT NULL,\n/);
	expect(statement).toMatch(/\n\s+handoff TEXT,\n/);
	expect(statement).not.toMatch(/handoff TEXT NOT NULL/);
	expect(statement).toContain('payload JSONB NOT NULL');
	expect(statement).toContain('delivery_key TEXT UNIQUE');
});

test('generated schema supports unsigned and signed failed-job storage and verified manual recovery', async () => {
	const isolated = await createIsolatedPostgres('starter_queue_schema');

	const fixture = await createNativePersistenceApplication({
		default: 'generated',
		connections: { generated: { url: isolated.url } },
		repositories: [failedJobRepository],
	});

	const handoff = createQueueHandoff({
		key: new Uint8Array(32).fill(27),
		audience: 'generated-app',
	});

	const payload = { longer: 1, a: { z: 2, b: 3 } };

	const identity = { actor: { kind: 'principal' as const, claims: { id: 7 } }, tenant: { id: 1 } };

	const token = handoff.seal('generated-job', payload, identity);

	try {
		await fixture.run(async (database) => {
			await database.execute({ text: failedJobSchema(), params: [] });
			await expect(
				database.execute({
					text: "INSERT INTO failed_job (job_name, payload, exception) VALUES ('anonymous', '{}', 'failure')",
					params: [],
				}),
			).rejects.toMatchObject({ code: 'DATABASE_NOT_NULL_CONSTRAINT' });
			const service = new FailedJobService(database.repository(failedJobRepository));

			const unsigned = await service.recordFailure({
				jobName: 'system-job',
				jobId: 'system-job-1',
				payload: {},
				exception: 'system failure',
			});

			expect(unsigned.handoff).toBeNull();
			const signed = await service.recordFailure({
				jobName: 'generated-job',
				jobId: 'stable-generated-job',
				payload,
				handoff: token,
				exception: 'trusted failure',
			});

			expect(signed.handoff).toBe(token);
			let replays = 0;

			await service.retry(signed.id, async (record) => {
				if (!record.handoff) {
					throw new Error('Generated schema lost authenticated identity');
				}

				expect(
					handoff.verify({
						name: record.job_name,
						payload: record.payload,
						handoff: record.handoff,
					}),
				).toEqual(identity);
				expect(record.job_id).toBe('stable-generated-job');
				replays++;
			});
			expect(replays).toBe(1);
			expect((await service.listRecent()).map((record) => record.id)).toEqual([unsigned.id]);
		});
	} finally {
		await fixture.close();
		await isolated.drop();
	}
});

test('generated rollback reports progress before execution and success only for a completed batch', () => {
	const source = renderRollbackTs();

	expect(source).toContain('Rolling back ');
	expect(source).not.toContain('rolled back ');
	expect(source).toMatch(
		/if \(rolledBack === 0\) \{\s*console.log\("Nothing to roll back."\);\s*\} else \{\s*console.log\("Rolled back last migration batch."\);/,
	);
});
