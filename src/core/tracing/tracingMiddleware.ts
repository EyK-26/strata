import type { Middleware } from '../http/middleware';
import { currentRequestMeta, requestMethod } from '../http/requestMetaContext';

import type { TracingRuntime } from './otel';
import { requireTelemetry } from './packages';
import { runWithTraceContext } from './traceContext';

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

function createTracingMiddleware(
	runtime: TracingRuntime,
	{ serverTiming = true }: { readonly serverTiming?: boolean } = {},
): Middleware {
	let api: ReturnType<typeof telemetryApi> | undefined;

	return async (request, next) => {
		const meta = currentRequestMeta();

		// A terminal response can re-enter response middleware while the original span is draining.
		if (meta.transport?.status !== undefined) {
			return next();
		}

		// With the first request, like the runtime of an application without a collector.
		api ??= telemetryApi();

		const { ROOT_CONTEXT, SpanKind, SpanStatusCode, trace } = api;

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

		const started = performance.now();

		return await telemetry.run(trace.setSpan(parent, span), () =>
			runWithTraceContext(correlation, async () => {
				try {
					const response = await next();

					const status = meta.transport?.status ?? response.status;

					span.setAttribute('http.response.status_code', status);

					if (status >= 500) {
						span.setStatus({ code: SpanStatusCode.ERROR });
					}

					const result = new Response(response.body, {
						status: response.status,
						statusText: response.statusText,
						headers: response.headers,
					});

					const headers = result.headers;

					headers.delete('tracestate');
					headers.set('x-trace-id', identity.traceId);
					headers.set('x-span-id', identity.spanId);
					// Preserve the sampling decision and validated tracestate through the standard propagator.
					telemetry.propagator.inject(trace.setSpan(parent, span), headers, {
						set: (carrier, key, value) => carrier.set(key, value),
					});

					if (serverTiming) {
						headers.set('server-timing', `app;dur=${(performance.now() - started).toFixed(2)}`);
					}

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

export type { TracingMetricsSnapshot } from './health';
export { renderTracingMetrics } from './health';
export type { TracingOptions, TracingRuntime } from './otel';
export {
	captureTracingOptions,
	createTracingRuntime,
	createUncollectedTracingRuntime,
	resolveTracingEndpoint,
	TRACES_SAMPLERS,
	tracingEnvSchema,
} from './otel';
export { createTracingMiddleware };
