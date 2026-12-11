// Preload: replace @opentelemetry/* with inert stubs to measure their share of import time.
import { plugin } from 'bun';
plugin({
	name: 'stub-otel',
	setup(build) {
		build.onResolve({ filter: /^@opentelemetry\// }, (args) => ({ path: args.path, namespace: 'stub' }));
		build.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
			contents: `const P = new Proxy(function(){}, { get: (t, k) => k === Symbol.toPrimitive ? () => '' : P, apply: () => P, construct: () => P });
export default P; export const context=P, trace=P, ROOT_CONTEXT=P, SpanKind=P, SpanStatusCode=P, createNoopMeter=P, ExportResultCode=P, AsyncLocalStorageContextManager=P, W3CTraceContextPropagator=P, OTLPTraceExporter=P, resourceFromAttributes=P, BatchSpanProcessor=P, AlwaysOffSampler=P, AlwaysOnSampler=P, ParentBasedSampler=P, TraceIdRatioBasedSampler=P, NodeTracerProvider=P, propagation=P, SimpleSpanProcessor=P, InMemorySpanExporter=P, diag=P, DiagLogLevel=P, isSpanContextValid=P, TraceFlags=P, metrics=P;`,
			loader: 'js',
		}));
	},
});
