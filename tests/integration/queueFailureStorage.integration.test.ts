import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { queueFailedCommand } from '@getstrata/cli/queueFailed';
import type { Migration } from '@getstrata/core/database/migrations/types';
import { JobRegistry } from '@getstrata/core/queue/jobRegistry';
import { collectQueueMetrics } from '@getstrata/core/queue/queueMetrics';
import { RedisStreamsWorker } from '@getstrata/core/queue/redisQueue';
import { SQL } from 'bun';

import { generateProject, resolveTemplateRoot } from '../../packages/strata-starter/src/generate';
import { defaultLayers } from '../../packages/strata-starter/src/presets';
import indexMigration from '../../src/db/migrations/0042_index_failed_job_failed_at';
import { withIsolatedPostgres } from '../helpers/isolatedPostgres';
import { withQueuePersistence } from '../helpers/queuePersistence';
import { startScriptedRedis } from '../helpers/scriptedRedisServer';

for (const entrypoint of ['Streams polling', 'queue:failed']) {
	test(`${entrypoint} rejects an unmigrated failed-job table`, async () => {
		await withQueuePersistence(async ({ application, invoke, run, services }) => {
			await run((database) =>
				database.execute({ text: 'ALTER TABLE failed_job DROP COLUMN delivery_key', params: [] }),
			);
			const registry = new JobRegistry();

			if (entrypoint === 'queue:failed') {
				await expect(
					queueFailedCommand(async () => ({
						application,
						invoke,
						queueServices: services,
						queueCapabilities: { failedJobs: undefined },
						registry,
					})),
				).rejects.toThrow('apply the failed_job delivery_key migration');

				return;
			}

			const server = startScriptedRedis(() => '+OK\r\n');

			const worker = new RedisStreamsWorker(server.url, services, registry, 0, ['unmigrated']);

			try {
				await expect(worker.run()).rejects.toThrow('apply the failed_job delivery_key migration');
				expect(server.commands).toEqual([]);
			} finally {
				worker.close();
				server.stop();
			}
		});
	});
}

test('queue metrics count a bounded sample without reading or hydrating failed-job payloads', async () => {
	await withQueuePersistence(async ({ run, services }) => {
		expect((await collectQueueMetrics(services)).failedCount).toBe(0);
		await run((database) =>
			database.execute({
				text: `INSERT INTO failed_job (job_name, payload, exception)
					SELECT 'metric job', to_jsonb('encoded string'::text), 'private'
					FROM generate_series(1, 1001)`,
				params: [],
			}),
		);
		expect((await collectQueueMetrics(services)).failedCount).toBe(1000);
	});
});

test('generated failed-job migration supports databases both with and without the delivery key', async () => {
	const root = mkdtempSync(join(tmpdir(), 'strata-failed-job-migration-'));

	try {
		const targetDir = join(root, 'generated');

		const plan = generateProject({
			projectName: 'generated',
			targetDir,
			layers: defaultLayers(),
			templateRoot: resolveTemplateRoot(),
		});

		const revision = 'src/db/migrations/0009_failed_job_storage.ts';

		expect(plan.artifacts).toContain(revision);
		const { default: storage }: { default: Migration } = await import(join(targetDir, revision));

		await withIsolatedPostgres(async ({ url }) => {
			const sql = new SQL(url);

			try {
				await sql.unsafe(
					'CREATE TABLE failed_job (id BIGSERIAL PRIMARY KEY, failed_at TIMESTAMPTZ NOT NULL)',
				);
				await sql.unsafe(
					"INSERT INTO failed_job (failed_at) VALUES ('2000-01-01'), ('2000-01-02')",
				);
				await storage.up(sql);
				await sql.unsafe("UPDATE failed_job SET delivery_key = 'stable' WHERE id = 1");
				await expect(
					sql.unsafe("UPDATE failed_job SET delivery_key = 'stable' WHERE id = 2"),
				).rejects.toThrow('unique constraint');
				await storage.down(sql);
				await storage.up(sql);
				expect(await sql.unsafe('SELECT delivery_key FROM failed_job WHERE id = 1')).toEqual([
					{ delivery_key: 'stable' },
				]);
				expect(
					await sql.unsafe(
						"SELECT indexname FROM pg_indexes WHERE tablename = 'failed_job' AND indexdef LIKE '%(delivery_key)'",
					),
				).toEqual([{ indexname: 'failed_job_delivery_key_key' }]);

				for (const migration of [storage, indexMigration]) {
					await migration.up(sql);
					const plan = await sql.begin(async (transaction) => {
						await transaction.unsafe('SET LOCAL enable_seqscan = off');

						return transaction.unsafe<Array<{ 'QUERY PLAN': string }>>(
							'EXPLAIN SELECT * FROM failed_job ORDER BY failed_at DESC LIMIT 1',
						);
					});

					expect(plan.map((row) => row['QUERY PLAN']).join('\n')).toContain(
						'idx_failed_job_failed_at',
					);
					await migration.down(sql);
					expect(
						await sql.unsafe("SELECT to_regclass('idx_failed_job_failed_at') AS storage_index"),
					).toEqual([{ storage_index: null }]);
				}
			} finally {
				await sql.close();
			}
		}, 'queue_storage_migration');
	} finally {
		rmSync(root, { force: true, recursive: true });
	}
});
