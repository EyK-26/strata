import { createAsyncContextStore } from '../runtime/asyncContextStore';

type TraceContext = {
	traceId: string;
	spanId: string;
	/** W3C flags; omitted flags propagate as unsampled. */
	traceFlags?: number;
};

const traceContextStorage = createAsyncContextStore<TraceContext | undefined>(
	'@getstrata/traceContext',
);

function runWithTraceContext<T>(
	context: TraceContext,
	callback: () => T | Promise<T>,
): T | Promise<T> {
	return traceContextStorage.run(context, callback);
}

/** A bounded W3C version-00 identity; baggage and tracestate never cross durable boundaries. */
function validTraceparent(value: unknown): value is string {
	return (
		typeof value === 'string' &&
		/^00-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}$/.test(value) &&
		value.slice(3, 35) !== '0'.repeat(32) &&
		value.slice(36, 52) !== '0'.repeat(16)
	);
}

function currentTraceparent(): string | undefined {
	const context = traceContextStorage.getStore();

	if (!context) {
		return undefined;
	}

	const flags = context.traceFlags ?? 0;

	if (!Number.isInteger(flags) || flags < 0 || flags > 255) {
		return undefined;
	}

	const parent =
		`00-${context.traceId}-${context.spanId}-${flags.toString(16).padStart(2, '0')}`;

	return validTraceparent(parent) ? parent : undefined;
}

/** Missing or malformed durable metadata cannot inherit an unrelated poller's trace. */
function runWithTraceparent<T>(parent: unknown, callback: () => T): T {
	if (!validTraceparent(parent)) {
		return traceContextStorage.getStore()
			? traceContextStorage.run(undefined, callback)
			: callback();
	}

	return traceContextStorage.run(
		{
			traceId: parent.slice(3, 35),
			spanId: parent.slice(36, 52),
			traceFlags: Number.parseInt(parent.slice(53, 55), 16),
		},
		callback,
	);
}

function currentTraceId(): string | null {
	return traceContextStorage.getStore()?.traceId ?? null;
}

export type { TraceContext };
export {
	currentTraceId,
	currentTraceparent,
	runWithTraceContext,
	runWithTraceparent,
	traceContextStorage,
	validTraceparent,
};
