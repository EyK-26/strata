import type { PrometheusRegistry } from '#core/metrics/prometheus';

/** The request counters a registry renders: one per series, and their sum by status. */
export function requestCounts(registry: PrometheusRegistry) {
	const counted = [
		...registry.renderMetrics().matchAll(/^http_requests_total\{.*,status="(\d{3})"\} (\d+)$/gm),
	];

	const byStatus: Record<string, number> = {};

	let total = 0;

	for (const [, status = '', count] of counted) {
		byStatus[status] = (byStatus[status] ?? 0) + Number(count);
		total += Number(count);
	}

	return { total, series: counted.length, byStatus };
}
