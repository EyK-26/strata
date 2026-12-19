import { expect, test } from 'bun:test';

import { createAppSchedule } from '@getstrata/bootstrap/schedule';
import { createAuditExporter } from '@getstrata/core/audit/exportAuditLogs';
import { createDeferredServices } from '@getstrata/core/contracts/container';
import { ExportAuditLogsJob } from '@getstrata/core/jobs/exportAuditLogsJob';

import { withPolicyPersistence } from '../helpers/policyPersistence';

function exporterBeforeSql(onSql: () => void) {
	return createAuditExporter({
		environment: { APP_ENV: 'test', SIEM_EXPORT_URL: 'http://siem.example.test/ingest' },
		runSql: async () => {
			onSql();
			throw new Error('Cancelled export must not enter SQL.');
		},
	});
}

test('queued audit jobs forward cancellation before SQL for injected and context exporters', async () => {
	const controller = new AbortController();

	const reason = new Error('cancel queued audit');

	let sql = 0;

	const exporter = exporterBeforeSql(() => {
		sql++;
	});

	controller.abort(reason);
	for (const job of [new ExportAuditLogsJob(exporter), new ExportAuditLogsJob()]) {
		await expect(
			job.handle(
				{},
				{
					jobId: 'audit-cancellation',
					signal: controller.signal,
					auditExport: exporter,
					services: createDeferredServices('unused').services,
				},
			),
		).rejects.toBe(reason);
	}

	expect(sql).toBe(0);
});

test('scheduled audit cancellation reaches the exporter after invocation admission', async () => {
	const controller = new AbortController();

	const reason = new Error('cancel scheduled audit');

	let sql = 0;

	const schedule = createAppSchedule({
		environment: { FEATURE_SIEM_EXPORT: 'true' },
		auditExport: exporterBeforeSql(() => {
			sql++;
		}),
		invoke: async (_envelope, work) => {
			controller.abort(reason);

			return await withPolicyPersistence(
				{
					unsafe: async () => {
						throw new Error('Unexpected SQL');
					},
					begin: async () => {
						throw new Error('Unexpected transaction');
					},
				},
				work,
			);
		},
	});

	const task = schedule.dueTasks().find((candidate) => candidate.name === 'audit-export');

	if (!task) {
		throw new Error('Missing audit schedule.');
	}

	await expect(
		task.run({
			taskName: 'audit-export',
			occurrenceId: 'audit-cancellation',
			scheduledAt: new Date(0),
			signal: controller.signal,
			assertOwnership: async () => {},
		}),
	).rejects.toBe(reason);
	expect(sql).toBe(0);
});
