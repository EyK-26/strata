import { CORE_TRACING_RUNTIME_TOKEN, LOGGER_TOKEN } from '#core/contracts/serviceTokens';
import { resourceService, type ServiceDeclaration } from '#core/contracts/services';
import {
	captureTracingOptions,
	createTracingRuntime,
	type TracingOptions,
} from '#core/tracing/tracingMiddleware';

/**
 * The application's telemetry, with its settings checked and captured now. Nothing is declared
 * without a collector or while tracing is disabled.
 */
export function createTracingServices(options: TracingOptions): readonly ServiceDeclaration[] {
	const captured = captureTracingOptions(options);

	const { exporter } = captured;

	if (!exporter) {
		return [];
	}

	return [
		resourceService(CORE_TRACING_RUNTIME_TOKEN, {
			// Closes before the logger.
			dependencies: [LOGGER_TOKEN],
			create: () => ({
				name: 'core.tracing',
				open: () => ({ ok: true, value: createTracingRuntime({ ...captured, exporter }) }),
				flush: (runtime) => runtime.forceFlush(),
				close: (runtime) => runtime.shutdown(),
			}),
		}),
	];
}
