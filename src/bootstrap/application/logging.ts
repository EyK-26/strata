import { defineEnvSchema, resolveEnv } from '#core/config/envSchema';
import {
	type BufferedLogOptions,
	BufferedLogSink,
	Logger,
	type LogSink,
	standardLogSink,
} from '#core/logging/logger';
import { isProductionEnv } from '#core/runtime/appEnv';

export const loggingEnvSchema = defineEnvSchema({
	LOG_LEVEL: { oneOf: ['debug', 'info', 'warn', 'error'] as const, default: 'info' },
});

export interface ApplicationLoggingOptions extends Omit<BufferedLogOptions, 'startPaused'> {
	readonly sink?: LogSink;
}

/** Holds the lines of one boot until its application writes them, or the failure of the boot does. */
export function openLogSink(options: ApplicationLoggingOptions = {}): BufferedLogSink {
	return new BufferedLogSink(options.sink ?? standardLogSink, { ...options, startPaused: true });
}

/** `openLogSink`, which also ends the sink as `closeSink` says when it refuses the options. */
export async function openBootLogSink(
	options: ApplicationLoggingOptions = {},
): Promise<BufferedLogSink> {
	try {
		return openLogSink(options);
	} catch (refusal) {
		const { sink, closeSink } = options;

		// What the close fails with does not replace why the boot failed.
		await openLogSink({ sink, closeSink })
			.close()
			.catch(() => undefined);

		throw refusal;
	}
}

/** The logger of one boot, over the sink the boot opened. */
export function createApplicationLogging(
	environment: Readonly<Record<string, string | undefined>>,
	sink: BufferedLogSink,
) {
	const { LOG_LEVEL: level } = resolveEnv(loggingEnvSchema, environment);

	const logger = new Logger('app', { level, sink, errorDetails: !isProductionEnv(environment) });

	return Object.freeze({ logger, sink });
}
