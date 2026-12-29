import {
	captureTracingOptions,
	createTracingRuntime,
	type TracingOptions,
	type TracingRuntime,
} from '../../src/core/tracing/tracingMiddleware';

/** The runtime of an application whose settings name a collector. */
export function collectedTracing(options: TracingOptions): TracingRuntime {
	const { exporter, ...captured } = captureTracingOptions(options);

	if (!exporter) {
		throw new Error('The settings name no collector.');
	}

	return createTracingRuntime({ ...captured, exporter });
}
