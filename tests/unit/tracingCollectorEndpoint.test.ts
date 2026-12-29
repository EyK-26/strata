import { afterAll, afterEach, expect, test } from 'bun:test';

import { context, ROOT_CONTEXT } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { InMemorySpanExporter } from '@opentelemetry/sdk-trace';

import { captureTracingOptions, type TracingRuntime } from '#core/tracing/otel';

import { collectedTracing } from '../helpers/collectedTracing';

const runtimes: TracingRuntime[] = [];

const paths: string[] = [];

const collector = Bun.serve({
	port: 0,
	async fetch(request) {
		await request.arrayBuffer();
		paths.push(new URL(request.url).pathname);

		return new Response(null);
	},
});

afterEach(async () => {
	await Promise.allSettled(runtimes.splice(0).map((runtime) => runtime.shutdown()));
	paths.length = 0;
});

afterAll(() => {
	collector.stop(true);
});

async function exportOneSpan(env: Record<string, string>): Promise<void> {
	const runtime = collectedTracing({ env, scheduledDelayMillis: 60_000 });

	runtimes.push(runtime);
	runtime.tracer.startSpan('probe').end();
	await runtime.forceFlush();
}

test('a base OTLP endpoint gets the traces path appended once', async () => {
	await exportOneSpan({ OTEL_EXPORTER_OTLP_ENDPOINT: `${collector.url.origin}/otlp/` });
	await exportOneSpan({ OTEL_EXPORTER_OTLP_ENDPOINT: `${collector.url.origin}/otlp/v1/traces` });

	expect(paths).toEqual(['/otlp/v1/traces', '/otlp/v1/traces']);
});

test('an unparseable collector endpoint is rejected', () => {
	expect(() => captureTracingOptions({ env: {}, endpoint: 'not a url' })).toThrow(
		new TypeError('Invalid tracing collector endpoint.'),
	);
	expect(() =>
		captureTracingOptions({ env: { OTEL_EXPORTER_OTLP_ENDPOINT: 'collector:4318' } }),
	).toThrow(new TypeError('Invalid tracing collector endpoint.'));
});

test('an application-installed context manager is kept and the framework one is released', () => {
	const key = Symbol.for('@getstrata/otel-context-installed');

	const state = globalThis as Record<symbol, boolean | undefined>;

	const previous = state[key];

	context.disable();
	delete state[key];
	const application = new AsyncLocalStorageContextManager().enable();

	expect(context.setGlobalContextManager(application)).toBe(true);

	try {
		const runtime = collectedTracing({ env: {}, exporter: new InMemorySpanExporter() });

		runtimes.push(runtime);
		const marker = ROOT_CONTEXT.setValue(Symbol('marker'), 1);

		expect(application.with(marker, () => context.active())).toBe(marker);
		expect(state[key]).toBe(true);
	} finally {
		context.disable();
		application.disable();

		if (previous) {
			// Leave the process as found: a framework-installed manager stays active.
			context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
			state[key] = previous;
		} else {
			delete state[key];
		}
	}
});
