import { createMetricsRoutes } from '#bootstrap/metricsRoutes';
import type { ReadOnlyObservation } from '#core/database/ownedReadOnlyObservation';
import {
	createFailedJobMetricsCollector,
	type FailedJobMetricsSnapshot,
	renderFailedJobMetrics,
} from '#core/queue/failedJobMetrics';

export async function failedJobMetricsContract(
	observeReadOnly: ReadOnlyObservation,
): Promise<void> {
	const collector = createFailedJobMetricsCollector({
		observeReadOnly,
		timeoutMs: 1000,
		sampleLimit: 500,
	});

	const snapshot: FailedJobMetricsSnapshot = await collector.collect();

	const text: string = renderFailedJobMetrics(snapshot);

	await createMetricsRoutes({
		authorization: { production: false },
		failedJobs: { observeReadOnly, sampleLimit: 500 },
	}).close();
	await collector.close();
	// @ts-expect-error Never configure implicit string deadlines.
	createFailedJobMetricsCollector({ observeReadOnly, timeoutMs: '1000' });
	// @ts-expect-error No caller-controlled labels/payloads enter the snapshot.
	renderFailedJobMetrics({ ...snapshot, workspaceId: 'private' });
	void text;
}
