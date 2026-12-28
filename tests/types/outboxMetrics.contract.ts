/** Compiled against source and packed exports; not executed. */
import { createMetricsRoutes } from '#bootstrap/metricsRoutes';
import type { ReadOnlyObservation } from '#core/database/ownedReadOnlyObservation';
import {
	createOutboxMetricsCollector,
	type OutboxMetricsSnapshot,
} from '#core/events/outbox/index';

export async function outboxMetricsContracts(observeReadOnly: ReadOnlyObservation): Promise<void> {
	const collector = createOutboxMetricsCollector({
		observeReadOnly,
		timeoutMs: 1000,
		sampleLimit: 500,
	});

	await createMetricsRoutes({
		authorization: { production: false },
		outbox: { observeReadOnly, timeoutMs: 1000 },
	}).close();
	const snapshot: OutboxMetricsSnapshot = await collector.collect();

	const lateness: number | null | undefined = snapshot.states[0]?.actionableLatenessSeconds;

	await collector.close();
	// @ts-expect-error Sample limits are numeric.
	createOutboxMetricsCollector({ observeReadOnly, sampleLimit: 'all' });
	// @ts-expect-error The routes build their own collector over a read-only session.
	createMetricsRoutes({ authorization: { production: false }, outbox: collector });
	void lateness;
}
