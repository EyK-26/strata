import { expect, test } from 'bun:test';

import { createDeferredServices } from '@getstrata/core/contracts/container';
import { ExportAuditLogsJob } from '@getstrata/core/jobs/exportAuditLogsJob';
import { InvalidateCacheTagsJob } from '@getstrata/core/jobs/invalidateCacheTagsJob';
import type { JobContext } from '@getstrata/core/queue';

const bareContext = (): JobContext => ({
	jobId: 'job-1',
	signal: new AbortController().signal,
	services: createDeferredServices('unused').services,
});

test('audit export refuses to run without a constructor or invocation exporter', async () => {
	const job = new ExportAuditLogsJob();

	await expect(job.handle()).rejects.toThrow(
		'Audit export requires an application-owned exporter.',
	);
	await expect(job.handle({ reason: 'scheduled' }, bareContext())).rejects.toThrow(
		'Audit export requires an application-owned exporter.',
	);

	let exports = 0;

	await job.handle({}, {
		...bareContext(),
		auditExport: async () => {
			exports += 1;

			return 0;
		},
	} satisfies JobContext);
	expect(exports).toBe(1);
});

test('cache tag invalidation refuses to run without a constructor or invocation cache', async () => {
	const job = new InvalidateCacheTagsJob();

	for (const context of [undefined, bareContext()]) {
		await expect(job.handle({ tags: ['reports'], scope: null }, context)).rejects.toThrow(
			'Cache invalidation requires an explicit invocation cache.',
		);
	}
});
