import { resolveEnv } from '#core/config/envSchema';
import { CORE_TRACING_RUNTIME_TOKEN, LOGGER_TOKEN } from '#core/contracts/serviceTokens';
import { resourceService, type ServiceDeclaration } from '#core/contracts/services';
import {
	captureTracingOptions,
	createTracingRuntime,
	createUncollectedTracingRuntime,
	tracingEnvSchema,
	type TracingOptions,
} from '#core/tracing/tracingMiddleware';

/**
 * The application's telemetry, with its settings checked and captured now. With an exporter the SDK
 * starts with the application, without one for the first request. Nothing is declared while tracing
 * is disabled.
 */
export function createTracingServices(options: TracingOptions): readonly ServiceDeclaration[] {
	const captured = captureTracingOptions(options);

	if (resolveEnv(tracingEnvSchema, captured.env ?? {}).OTEL_SDK_DISABLED) {
		return [];
	}

	return [
		resourceService(CORE_TRACING_RUNTIME_TOKEN, {
			// Closes before the logger.
			dependencies: [LOGGER_TOKEN],
			create: () => ({
				name: 'core.tracing',
				open: () => ({
					ok: true,
					value: captured.exporter
						? createTracingRuntime(captured)
						: createUncollectedTracingRuntime(captured),
				}),
				flush: (runtime) => runtime.forceFlush(),
				close: (runtime) => runtime.shutdown(),
			}),
		}),
	];
}
