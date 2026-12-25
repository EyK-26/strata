import { ExportAuditLogsJob } from '@getstrata/core/jobs/exportAuditLogsJob';
import { InvalidateCacheTagsJob } from '@getstrata/core/jobs/invalidateCacheTagsJob';
import type { JobRegistry } from '@getstrata/core/queue/jobRegistry';

import type { JobManifestEntry } from '../discovery';

const SYSTEM_JOB_NAMES = Object.freeze([
	InvalidateCacheTagsJob.jobName,
	ExportAuditLogsJob.jobName,
]);

function registerDefaultJobs(registry: JobRegistry): void {
	registry.register(InvalidateCacheTagsJob.jobName, () => {
		return new InvalidateCacheTagsJob();
	});
	registry.register(ExportAuditLogsJob.jobName, () => new ExportAuditLogsJob());
}

/** Register what the application, its modules and its integrations declare as jobs. */
function registerJobs(registry: JobRegistry, jobs: readonly JobManifestEntry[]): void {
	for (const job of jobs) {
		if (typeof job === 'function') {
			registry.register(job.jobName, (services) => new job(services));
		} else {
			registry.register(job.name, job.create);
		}
	}
}

export { registerDefaultJobs, registerJobs, SYSTEM_JOB_NAMES };
