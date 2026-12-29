/** Compiled by the type check; never executed. */
import { InMemorySpanExporter } from '@opentelemetry/sdk-trace';

import { createMetricsRoutes } from '#bootstrap/metricsRoutes';
import { renderTracingMetrics, type TracingMetricsSnapshot } from '#core/tracing/health';
import {
	type CollectedTracingOptions,
	createTracingMiddleware,
	createTracingRuntime,
	type TracingOptions,
	type TracingRuntime,
} from '#core/tracing/tracingMiddleware';

export async function tracingContracts(): Promise<void> {
	const options: CollectedTracingOptions = {
		env: {},
		exporter: new InMemorySpanExporter(),
		sampleRatio: 0.1,
		maxQueueSize: 1024,
		exportTimeoutMillis: 3000,
	};

	const runtime: TracingRuntime = createTracingRuntime(options);

	createMetricsRoutes({ authorization: { production: false }, tracing: runtime });
	// @ts-expect-error Middleware requires an application-owned runtime.
	createTracingMiddleware();
	const response: Response = await createTracingMiddleware(runtime)(
		new Request('http://shop'),
		async () => new Response(),
	);

	const span = runtime.tracer.startSpan('business-operation');

	const identity: string = span.spanContext().traceId;

	span.end();
	const snapshot: TracingMetricsSnapshot = runtime.metrics();

	const metrics: string = renderTracingMetrics(snapshot);

	void metrics;
	await runtime.forceFlush();
	await runtime.shutdown();
	// @ts-expect-error Sampling ratios are numeric, never implicit string flags.
	createTracingRuntime({ ...options, sampleRatio: '0.1' });
	const uncollected: TracingOptions = { env: {} };

	// @ts-expect-error A runtime needs the exporter of a collector.
	createTracingRuntime(uncollected);
	// @ts-expect-error Exporter implementations must satisfy the SDK ownership contract.
	createTracingRuntime({ env: {}, exporter: {} });
	void [response, identity];
}
