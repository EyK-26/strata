/** Compiled against source and packed package exports; not executed. */
import { createMetricsRoutes, createMetricsRuntime } from '@getstrata/bootstrap/metricsRoutes';
import type { ServiceToken } from '@getstrata/core/contracts/token';
import {
	type DatabasePoolMetrics,
	type DatabasePoolSnapshot,
	renderDatabasePoolMetrics,
} from '@getstrata/core/database/acquisitionMetrics';
import { DATABASE_POOL_METRICS_TOKEN } from '@getstrata/core/database/tokens';

export function databasePoolMetricsContract(
	metrics: DatabasePoolMetrics,
	snapshot: DatabasePoolSnapshot,
): void {
	const token: ServiceToken<DatabasePoolMetrics> = DATABASE_POOL_METRICS_TOKEN;

	const runtime = createMetricsRuntime({ databasePools: metrics });

	createMetricsRoutes(runtime.options);
	renderDatabasePoolMetrics(metrics.snapshot());
	const waiting: number = snapshot.waiting;

	// @ts-expect-error Pool observations expose no counter mutation port.
	metrics.acquire();
	// @ts-expect-error Observed gauges are read-only.
	snapshot.inflight = 0;
	void token;
	void waiting;
}
