import { expect, test } from 'bun:test';

import { createMetricsRoutes, createMetricsRuntime } from '@getstrata/bootstrap/metricsRoutes';
import { createOwnedReadOnlyObservation } from '@getstrata/core/database/ownedReadOnlyObservation';
import { Schema } from '@getstrata/core/database/schema';
import { createOutboxMigration } from '@getstrata/core/events/outbox';
import { SQL } from 'bun';

import { postgresUrlOptions } from '../../src/core/database/postgresNative';
import { isolatedConnection, withIsolatedPostgres } from '../helpers/isolatedPostgres';
import { createNativePersistenceApplication } from '../helpers/nativePersistenceApplication';
import { restoreEnvVar } from '../helpers/restoreEnv';

test('PostgreSQL metrics runtime coalesces authenticated scrapes, isolates a failing collector and recovers', () =>
	withIsolatedPostgres(async (database) => {
		const configured = isolatedConnection(database);

		const admin = new SQL({ ...postgresUrlOptions(database.url), max: 1 });

		const native = await createNativePersistenceApplication({
			default: 'test',
			connections: { test: configured },
		});

		const token = process.env.METRICS_TOKEN;

		process.env.METRICS_TOKEN = 'postgres-metrics-fixture';
		let runtime: ReturnType<typeof createMetricsRuntime> | undefined;

		try {
			const observeReadOnly = createOwnedReadOnlyObservation(
				native.application,
				'test',
				configured,
			);

			await Schema.run(admin, 'pgsql', (schema) => {
				schema.create('failed_job', (table) => {
					table.id();
					table.string('job_name');
					table.text('job_id').nullable();
					table.text('payload');
					table.text('exception');
					table.timestamp('failed_at').defaultRaw('CURRENT_TIMESTAMP');
				});
			});
			await createOutboxMigration('fixture', 'pgsql').up(admin);
			runtime = createMetricsRuntime({
				failedJobs: { observeReadOnly },
				outbox: { observeReadOnly },
			});
			const routes = createMetricsRoutes(runtime.options);

			const request = () =>
				new Request('http://local/metrics', {
					headers: { authorization: 'Bearer postgres-metrics-fixture' },
				});

			expect((await routes['/metrics'](new Request('http://local/metrics'))).status).toBe(404);
			const bodies = await Promise.all(
				Array.from({ length: 20 }, () =>
					routes['/metrics'](request()).then((response) => response.text()),
				),
			);

			expect(new Set(bodies).size).toBe(1);
			expect(bodies[0]).toContain('strata_outbox_collector_success 1');
			expect(bodies[0]).toContain('strata_queue_failed_job_collector_success 1');
			await admin.unsafe('ALTER TABLE strata_outbox_delivery RENAME TO saved_delivery');
			await expect(runtime.options.outbox?.collect()).rejects.toThrow();
			const failed = await routes['/metrics'](request()).then((response) => response.text());

			expect(failed).toContain('strata_outbox_collector_success 0');
			expect(failed).toContain('strata_queue_failed_job_collector_success 1');
			await admin.unsafe('ALTER TABLE saved_delivery RENAME TO strata_outbox_delivery');
			expect(
				(await runtime.options.outbox?.collect())?.states.every((row) => row.count === 0),
			).toBe(true);
		} finally {
			await runtime?.close();
			await native.close();
			await admin.close();
			restoreEnvVar('METRICS_TOKEN', token);
		}
	}, 'b2_metrics_rt'));
