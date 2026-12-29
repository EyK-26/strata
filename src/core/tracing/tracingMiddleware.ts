import type { Middleware } from '../http/middleware';
import { currentRequestMeta, requestMethod } from '../http/requestMetaContext';

import type { TracingRuntime } from './otel';
import { requireTelemetry } from './packages';
import { receivedTraceparent, runWithTraceContext } from './traceContext';

const headerGetter = {
	keys: (headers: Headers) => [...headers.keys()],
	get: (headers: Headers, key: string) => headers.get(key) ?? undefined,
};

const methods = new Set([
	'GET',
	'POST',
	'PUT',
	'PATCH',
	'DELETE',
	'HEAD',
	'OPTIONS',
	'CONNECT',
	'TRACE',
]);

const telemetryApi = (): typeof import('@opentelemetry/api') =>
	requireTelemetry('@opentelemetry/api');

/** The answer of a request with the ids of its trace, and how long the application took. */
function identifiedResponse(
	response: Response,
	{ traceId, spanId }: { readonly traceId: string; readonly spanId: string },
	started: number | undefined,
): Response {
	const result = new Response(response.body, response);

	const { headers } = result;

	headers.delete('tracestate');
	headers.set('x-trace-id', traceId);
	headers.set('x-span-id', spanId);

	if (started !== undefined) {
		headers.set('server-timing', `app;dur=${(performance.now() - started).toFixed(2)}`);
	}

	return result;
}

function createTracingMiddleware(
	runtime: TracingRuntime,
	{ serverTiming = true }: { readonly serverTiming?: boolean } = {},
): Middleware {
	const { ROOT_CONTEXT, SpanKind, SpanStatusCode, trace } = telemetryApi();

	return async (request, next) => {
		const meta = currentRequestMeta();

		// A terminal response can re-enter response middleware while the original span is draining.
		if (meta.transport?.status !== undefined) {
			return next();
		}

		const telemetry = runtime;

		const declared = requestMethod(request);

		const method = methods.has(declared) ? declared : '_OTHER';

		const route = meta.routeTemplate ?? '__unmatched__';

		const parent = telemetry.propagator.extract(ROOT_CONTEXT, request.headers, headerGetter);

		const span = telemetry.tracer.startSpan(
			`${method} ${route}`,
			{
				kind: SpanKind.SERVER,
				attributes: { 'http.request.method': method, 'http.route': route },
			},
			parent,
		);

		const identity = span.spanContext();

		const correlation = {
			traceId: identity.traceId,
			spanId: identity.spanId,
			traceFlags: identity.traceFlags,
		};

		const started = serverTiming ? performance.now() : undefined;

		return await telemetry.run(trace.setSpan(parent, span), () =>
			runWithTraceContext(correlation, async () => {
				try {
					const response = await next();

					const status = meta.transport?.status ?? response.status;

					span.setAttribute('http.response.status_code', status);

					if (status >= 500) {
						span.setStatus({ code: SpanStatusCode.ERROR });
					}

					const result = identifiedResponse(response, identity, started);

					// Preserve the sampling decision and validated tracestate through the standard propagator.
					telemetry.propagator.inject(trace.setSpan(parent, span), result.headers, {
						set: (carrier, key, value) => carrier.set(key, value),
					});

					return result;
				} catch (error) {
					// Exception text, URL, cookies and headers may contain secrets: do not record them.
					const status = meta.transport?.status;

					if (status !== undefined) {
						span.setAttribute('http.response.status_code', status);
					}

					if (status === undefined || status >= 500) {
						span.setStatus({ code: SpanStatusCode.ERROR });
					}

					throw error;
				} finally {
					span.end();
				}
			}),
		);
	};
}

/**
 * The step of an application without a collector, where nobody reads a span: a request gets the
 * ids that its answer, its log lines and its jobs name it by. OpenTelemetry is not loaded.
 */
function createCorrelationMiddleware({
	serverTiming = true,
}: { readonly serverTiming?: boolean } = {}): Middleware {
	return async (request, next) => {
		// A terminal response can re-enter response middleware, as with a collector.
		if (currentRequestMeta().transport?.status !== undefined) {
			return next();
		}

		const header = request.headers.get('traceparent');

		const parent = header ? receivedTraceparent(header) : undefined;

		const random = crypto.getRandomValues(new Uint8Array(24)).toHex();

		const traceId = parent?.slice(3, 35) ?? random.slice(16);

		const spanId = random.slice(0, 16);

		const traceFlags = parent ? Number.parseInt(parent.slice(53), 16) & 1 : 1;

		const identity = { traceId, spanId, traceFlags };

		const started = serverTiming ? performance.now() : undefined;

		const result = identifiedResponse(await runWithTraceContext(identity, next), identity, started);

		result.headers.set('traceparent', `00-${traceId}-${spanId}-0${traceFlags}`);

		return result;
	};
}

export type { TracingMetricsSnapshot } from './health';
export { renderTracingMetrics } from './health';
export type { CollectedTracingOptions, TracingOptions, TracingRuntime } from './otel';
export {
	captureTracingOptions,
	createTracingRuntime,
	resolveTracingEndpoint,
	TRACES_SAMPLERS,
	tracingEnvSchema,
} from './otel';
export { createCorrelationMiddleware, createTracingMiddleware };
