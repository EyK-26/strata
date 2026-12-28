interface MetricLabels {
	method: string;
	path: string;
	status: string;
}

const HTTP_DURATION_BUCKETS_MS = [5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000] as const;

/** The most label sets one registry keeps, before the rest share one overflow series. */
const MAX_SERIES = 4096;

type DurationHistogram = {
	cumulative: number[];
	sum: number;
	count: number;
};

function emptyHistogram(): DurationHistogram {
	return {
		cumulative: HTTP_DURATION_BUCKETS_MS.map(() => 0),
		sum: 0,
		count: 0,
	};
}

class PrometheusRegistry {
	private readonly seriesLabels = new Map<string, MetricLabels>();
	// Only retain normalized, admitted labels. Overflow paths never occupy this slot.
	private recent?: { key: string; labels: MetricLabels };

	private readonly httpRequestsTotal = new Map<string, { labels: MetricLabels; count: number }>();
	private readonly httpRequestDurationMs = new Map<string, DurationHistogram>();

	/** Forget every count, between two tests. */
	clear(): void {
		this.recent = undefined;
		this.seriesLabels.clear();
		this.httpRequestsTotal.clear();
		this.httpRequestDurationMs.clear();
	}

	/** Count and time one completed request using the same normalized series. */
	recordHttpRequest(labels: MetricLabels, durationMs: number): void {
		const series = this.series(labels);

		this.increment(series);

		if (Number.isFinite(durationMs) && durationMs >= 0) {
			this.observe(series.key, durationMs);
		}
	}

	private increment({ key, labels }: { key: string; labels: MetricLabels }): void {
		const counter = this.httpRequestsTotal.get(key);

		if (counter) {
			counter.count++;
		} else {
			this.httpRequestsTotal.set(key, { labels, count: 1 });
		}
	}

	private observe(key: string, durationMs: number): void {
		let histogram = this.httpRequestDurationMs.get(key);

		if (!histogram) {
			histogram = emptyHistogram();
			this.httpRequestDurationMs.set(key, histogram);
		}

		histogram.count += 1;
		histogram.sum += durationMs;

		for (let index = 0; index < HTTP_DURATION_BUCKETS_MS.length; index += 1) {
			const bound = HTTP_DURATION_BUCKETS_MS[index];

			if (bound !== undefined && durationMs <= bound) {
				const count = histogram.cumulative[index] ?? 0;

				histogram.cumulative[index] = count + 1;
			}
		}
	}

	renderMetrics(): string {
		const lines: string[] = [
			'# HELP http_requests_total Total HTTP requests processed.',
			'# TYPE http_requests_total counter',
		];

		for (const [key, { count }] of this.httpRequestsTotal) {
			lines.push(`http_requests_total{${key}} ${count}`);
		}

		lines.push(
			'# HELP http_request_duration_ms HTTP request duration in milliseconds.',
			'# TYPE http_request_duration_ms histogram',
		);

		for (const [key, histogram] of this.httpRequestDurationMs) {
			for (let index = 0; index < HTTP_DURATION_BUCKETS_MS.length; index += 1) {
				const bound = HTTP_DURATION_BUCKETS_MS[index];

				lines.push(
					`http_request_duration_ms_bucket{${key},le="${bound}"} ${histogram.cumulative[index] ?? 0}`,
				);
			}

			lines.push(`http_request_duration_ms_bucket{${key},le="+Inf"} ${histogram.count}`);
			lines.push(`http_request_duration_ms_sum{${key}} ${histogram.sum}`);
			lines.push(`http_request_duration_ms_count{${key}} ${histogram.count}`);
		}

		return `${lines.join('\n')}\n`;
	}

	private series(labels: MetricLabels): { key: string; labels: MetricLabels } {
		const recent = this.recent;

		if (
			recent &&
			recent.labels.method === labels.method &&
			recent.labels.path === labels.path &&
			recent.labels.status === labels.status
		) {
			return recent;
		}

		const normalized = {
			method: /^(GET|HEAD|POST|PUT|PATCH|DELETE|CONNECT|OPTIONS|TRACE)$/.test(labels.method)
				? labels.method
				: 'OTHER',
			path: labels.path.length <= 512 ? labels.path : '__overflow__',
			status: /^[1-5][0-9]{2}$/.test(labels.status) ? labels.status : '000',
		};

		const escapeLabel = (value: string) =>
			value.replaceAll('\\', '\\\\').replaceAll('\n', '\\n').replaceAll('"', '\\"');

		const encode = (value: MetricLabels) =>
			`method="${value.method}",path="${escapeLabel(value.path)}",status="${value.status}"`;

		const key = encode(normalized);

		const known = this.seriesLabels.get(key);

		if (known) {
			this.recent = { key, labels: known };

			return this.recent;
		}

		if (this.seriesLabels.size >= MAX_SERIES) {
			const overflow = { method: 'OTHER', path: '__overflow__', status: '000' };

			const overflowKey = encode(overflow);

			this.seriesLabels.set(overflowKey, overflow);

			return { key: overflowKey, labels: overflow };
		}

		this.seriesLabels.set(key, normalized);

		this.recent = { key, labels: normalized };

		return this.recent;
	}
}

export { PrometheusRegistry };
