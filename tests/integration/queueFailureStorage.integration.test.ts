import { expect, test } from 'bun:test';

import { queueFailedCommand } from '@getstrata/cli/queueFailed';
import type { Migration } from '@getstrata/core/database/migrations/types';
import { JobRegistry } from '@getstrata/core/queue/jobRegistry';
import { createQueueHandoff } from '@getstrata/core/queue/queueHandoff';
import { collectQueueMetrics } from '@getstrata/core/queue/queueMetrics';
import { RedisStreamsWorker } from '@getstrata/core/queue/redisQueue';
import { SQL } from 'bun';

import { compileStarterFeatures } from '../../packages/strata-starter/src/featurePlan';
import { defaultLayers } from '../../packages/strata-starter/src/presets';
import { renderStarterSchemaMigration } from '../../packages/strata-starter/src/renderMigrations';
import createFailedJobs from '../../src/db/migrations/0008_create_failed_jobs';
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
				).rejects.toThrow('migrate the failed_job table');

				return;
			}

			const server = startScriptedRedis(() => '+OK\r\n');

			const worker = new RedisStreamsWorker(server.url, services, registry, 0, ['unmigrated']);

			try {
				await expect(worker.run()).rejects.toThrow('migrate the failed_job table');
				expect(server.commands).toEqual([]);
			} finally {
				worker.close();
				server.stop();
			}
		});
	});
}

test('queue metrics count a bounded sample without reading failed-job payloads', async () => {
	await withQueuePersistence(async ({ run, services }) => {
		expect((await collectQueueMetrics(services)).failedCount).toBe(0);
		await run((database) =>
			database.execute({
				text: `INSERT INTO failed_job (job_name, job_id, payload, exception)
					SELECT 'metric job', 'metric-' || n, to_jsonb('encoded string'::text), 'private'
					FROM generate_series(1, 1001) AS n`,
				params: [],
			}),
		);
		expect((await collectQueueMetrics(services)).failedCount).toBe(1000);
	});
});

test('the starter schema indexes failed jobs by failure time', async () => {
	const transpiled = new Bun.Transpiler({ loader: 'ts' }).transformSync(
		renderStarterSchemaMigration(compileStarterFeatures(defaultLayers())),
	);

	const { default: starter }: { default: Migration } = await import(
		`data:text/javascript;base64,${Buffer.from(transpiled).toString('base64')}`
	);

	await withIsolatedPostgres(async ({ url }) => {
		const sql = new SQL(url);

		const newestFirst = async () =>
			(
				await sql.begin(async (transaction) => {
					await transaction.unsafe('SET LOCAL enable_seqscan = off');

					return transaction.unsafe<Array<{ 'QUERY PLAN': string }>>(
						'EXPLAIN SELECT * FROM failed_job ORDER BY failed_at DESC LIMIT 1',
					);
				})
			)
				.map((row) => row['QUERY PLAN'])
				.join('\n');

		try {
			await starter.up(sql);
			expect(await newestFirst()).toContain('idx_failed_job_failed_at');
			await sql.unsafe(
				`INSERT INTO failed_job (job_name, job_id, payload, exception, delivery_key)
					VALUES ('job', 'first', '{}', 'failed', 'stable')`,
			);
			await expect(
				sql.unsafe(
					`INSERT INTO failed_job (job_name, job_id, payload, exception, delivery_key)
						VALUES ('job', 'second', '{}', 'failed', 'stable')`,
				),
			).rejects.toThrow('unique constraint');
		} finally {
			await sql.close();
		}
	}, 'queue_storage_migration');
});

test('the fixture migration requires a job id, one row per delivery key and keeps a large handoff', async () => {
	await withIsolatedPostgres(async ({ url }) => {
		const sql = new SQL(url);

		const anonymous = () =>
			sql.unsafe(
				"INSERT INTO failed_job (job_name, payload, exception) VALUES ('job', '{}', 'failed')",
			);

		try {
			await createFailedJobs.up(sql);
			await expect(anonymous()).rejects.toThrow('job_id');
			expect(
				await sql.unsafe("SELECT to_regclass('idx_failed_job_failed_at')::text AS storage_index"),
			).toEqual([{ storage_index: 'idx_failed_job_failed_at' }]);

			const handoff = createQueueHandoff({
				key: new Uint8Array(32).fill(37),
				audience: 'fixture-storage',
			});

			const payload = { nested: { value: 7 } };

			const identity = {
				actor: { kind: 'principal' as const, claims: { id: 7, data: 'x'.repeat(16000) } },
				tenant: { id: 1 },
			};

			const sealed = handoff.seal('owned-job', payload, identity);

			const delivery = (jobId: string) =>
				sql.unsafe(
					`INSERT INTO failed_job (job_name, job_id, handoff, delivery_key, payload, exception)
						VALUES ('owned-job', $1, $2, 'entry', $3::jsonb, 'failed')`,
					[jobId, sealed, payload],
				);

			await delivery('first');
			await expect(delivery('second')).rejects.toThrow('duplicate key');

			const [row] = await sql.unsafe<{ handoff: string }[]>('SELECT handoff FROM failed_job');

			expect(sealed.length).toBeGreaterThan(16000);
			expect(row?.handoff).toBe(sealed);
			expect(handoff.verify({ name: 'owned-job', payload, handoff: row?.handoff ?? '' })).toEqual(
				identity,
			);
		} finally {
			await sql.close();
		}
	}, 'queue_storage_identity');
});
