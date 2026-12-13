import { defineEnvSchema, resolveEnv } from '@getstrata/core/config/envSchema';
import {
	type BufferedLogOptions,
	BufferedLogSink,
	Logger,
	type LogSink,
	standardLogSink,
} from '@getstrata/core/logging/logger';
import { isProductionEnv } from '@getstrata/core/runtime/appEnv';

export const loggingEnvSchema = defineEnvSchema({
	LOG_LEVEL: { oneOf: ['debug', 'info', 'warn', 'error'] as const, default: 'info' },
});

export interface ApplicationLoggingOptions extends Omit<BufferedLogOptions, 'startPaused'> {
	readonly sink?: LogSink;
}

/** Created per boot; the canonical application owns flush/close, including startup failure. */
export function createApplicationLogging(
	environment: Readonly<Record<string, string | undefined>>,
	options: ApplicationLoggingOptions = {},
) {
	const { LOG_LEVEL: level } = resolveEnv(loggingEnvSchema, environment);

	const sink = new BufferedLogSink(options.sink ?? standardLogSink, {
		...options,
		startPaused: true,
	});

	const logger = new Logger('app', { level, sink, errorDetails: !isProductionEnv(environment) });

	return Object.freeze({ logger, sink });
}
