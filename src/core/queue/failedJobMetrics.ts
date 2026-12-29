import {
	createSampleCollector,
	type SampleCollector,
	type SampleOptions,
} from '../metrics/sampleCollector';

interface FailedJobMetricsSnapshot {
	readonly count: number;
	readonly capped: boolean;
}

function createFailedJobMetricsCollector(
	options: SampleOptions,
): SampleCollector<FailedJobMetricsSnapshot> {
	return createSampleCollector('failedJobs', options, async (database, sampleLimit) => {
		const { length } = await database.execute({
			text: 'SELECT id FROM failed_job LIMIT $1',
			params: [sampleLimit + 1],
		});

		return { count: Math.min(length, sampleLimit), capped: length > sampleLimit };
	});
}

function renderFailedJobMetrics(snapshot: FailedJobMetricsSnapshot): string {
	return `# HELP strata_queue_failed_job_collector_success Whether failed-job collection succeeded.
# TYPE strata_queue_failed_job_collector_success gauge
strata_queue_failed_job_collector_success 1
# HELP strata_queue_failed_jobs_sample Capped retained failed-job count; a lower bound when capped.
# TYPE strata_queue_failed_jobs_sample gauge
strata_queue_failed_jobs_sample ${snapshot.count}
# HELP strata_queue_failed_jobs_sample_capped Whether the failed-job sample is truncated.
# TYPE strata_queue_failed_jobs_sample_capped gauge
strata_queue_failed_jobs_sample_capped ${Number(snapshot.capped)}
`;
}

export type { FailedJobMetricsSnapshot };
export { createFailedJobMetricsCollector, renderFailedJobMetrics };
