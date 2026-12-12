import { expect, spyOn, test } from 'bun:test';

import { createWebServer } from '@getstrata/bootstrap/web/server';
import { LifecycleCoordinator } from '@getstrata/core/lifecycle/gracefulShutdown';
import {
	createTracingMiddleware,
	createTracingRuntime,
} from '@getstrata/core/tracing/tracingMiddleware';
import { InMemorySpanExporter } from '@opentelemetry/sdk-trace-base';

import { bounded, deferred, pending } from '../fixtures/applicationOwnershipSupport';

for (const dispatch of ['route', 'fallback'] as const) {
	test(`${dispatch}: a disconnect drains both handlers before flushing their traces`, async () => {
		const lifecycle = new LifecycleCoordinator({ timeoutMs: 3000 });

		const exporter = new InMemorySpanExporter();

		const runtime = createTracingRuntime({ exporter, scheduledDelayMillis: 60_000 });

		const tracing = createTracingMiddleware(runtime);

		const enteredLost = deferred(),
			enteredKept = deferred();

		const releaseLost = deferred(),
			releaseKept = deferred();

		const lostFinished = deferred(),
			observedAbort = deferred();

		const stopped = deferred(),
			flushing = deferred(),
			releaseFlush = deferred();

		const order: string[] = [];

		const handler = async (request: Request) => {
			const lost = new URL(request.url).pathname === '/lost';

			const response = await tracing(request, async () => {
				if (lost) {
					request.signal.addEventListener('abort', () => observedAbort.resolve(), { once: true });
					enteredLost.resolve();
					await releaseLost.promise;
					order.push('lost');
				} else {
					enteredKept.resolve();
					await releaseKept.promise;
					order.push('kept');
				}

				return new Response('finished');
			});

			if (lost) {
				lostFinished.resolve();
			}

			return response;
		};

		const server = createWebServer({
			port: 0,
			native: { hostname: '127.0.0.1' },
			lifecycle,
			...(dispatch === 'route'
				? { routes: { '/lost': handler, '/kept': handler } }
				: { handle: handler }),
		});

		lifecycle.register('transport-stopped', () => stopped.resolve(), 'stop');
		lifecycle.register(
			'tracing',
			async () => {
				await runtime.forceFlush();
				flushing.resolve();
				await releaseFlush.promise;
				order.push('flush');
			},
			'flush',
		);
		lifecycle.register(
			'infrastructure',
			() => {
				order.push('close');
			},
			'close',
		);
		const controller = new AbortController();

		const lost = fetch(new URL('/lost', server.url), {
			signal: controller.signal,
			headers: { traceparent: `00-${'a'.repeat(32)}-${'1'.repeat(16)}-01` },
		})
			.then((response) => response.text())
			.catch(() => undefined);

		const kept = fetch(new URL('/kept', server.url), {
			headers: { traceparent: `00-${'b'.repeat(32)}-${'2'.repeat(16)}-01` },
		}).then((response) => response.text());

		// Attach a handler immediately so fixture cleanup can always observe a failed fetch.
		void kept.catch(() => {});
		try {
			await bounded(Promise.all([enteredLost.promise, enteredKept.promise]), 'both admissions');
			const shutdown = lifecycle.shutdown('CLIENT_DISCONNECT');

			await bounded(stopped.promise, 'transport stop');
			controller.abort();
			await bounded(observedAbort.promise, 'server observed disconnect');
			await bounded(lost, 'client cancellation');
			await pending(shutdown);
			expect(order).toEqual([]);
			expect(exporter.getFinishedSpans()).toHaveLength(0);

			releaseLost.resolve();
			await bounded(lostFinished.promise, 'disconnected handler completion');
			await pending(shutdown);
			expect(order).toEqual(['lost']);
			expect(exporter.getFinishedSpans()).toHaveLength(0);

			releaseKept.resolve();
			expect(await bounded(kept, 'surviving response')).toBe('finished');
			await bounded(flushing.promise, 'trace flush');
			expect(
				exporter
					.getFinishedSpans()
					.map((span) => span.spanContext().traceId)
					.sort(),
			).toEqual(['a'.repeat(32), 'b'.repeat(32)]);
			await pending(shutdown);
			expect(order).toEqual(['lost', 'kept']);

			releaseFlush.resolve();
			const result = await bounded(shutdown, 'shutdown');

			expect(result).toEqual({ successful: true, timedOut: false, errors: [] });
			expect(order).toEqual(['lost', 'kept', 'flush', 'close']);
		} finally {
			releaseLost.resolve();
			releaseKept.resolve();
			releaseFlush.resolve();
			controller.abort();
			await server.stop(true);
			await Promise.allSettled([lost, kept]);
			await runtime.shutdown();
		}
	});
}

test('a native stop rejection preserves its exact failure and blocks unsafe cleanup', async () => {
	const lifecycle = new LifecycleCoordinator({ timeoutMs: 1000 });

	const server = createWebServer({ port: 0, lifecycle, handle: () => new Response('ok') });

	const failure = new Error('native transport stop failed');

	const stop = server.stop.bind(server);

	const forced = deferred();

	const phases: string[] = [];

	const logging = spyOn(console, 'error').mockImplementation(() => {});

	const stopping = spyOn(server, 'stop').mockImplementation((force) => {
		if (force) {
			forced.resolve();

			return stop(true);
		}

		return Promise.reject(failure);
	});

	lifecycle.register(
		'tracing',
		() => {
			phases.push('flush');
		},
		'flush',
	);
	lifecycle.register(
		'database',
		() => {
			phases.push('close');
		},
		'close',
	);
	try {
		const result = await bounded(lifecycle.shutdown(), 'native failure');

		await bounded(forced.promise, 'forced transport stop');
		expect(result.successful).toBe(false);
		expect(result.timedOut).toBe(false);
		expect(result.errors).toHaveLength(1);
		expect(result.errors[0]?.phase).toBe('drain');
		expect(result.errors[0]?.error).toBe(failure);
		expect(phases).toEqual([]);
	} finally {
		stopping.mockRestore();
		logging.mockRestore();
		await stop(true);
	}
});

test('a disconnected handler that remains active still reaches the shutdown deadline', async () => {
	const lifecycle = new LifecycleCoordinator({ timeoutMs: 100 });

	const entered = deferred(),
		release = deferred(),
		aborted = deferred(),
		finished = deferred();

	const phases: string[] = [];

	const server = createWebServer({
		port: 0,
		native: { hostname: '127.0.0.1' },
		lifecycle,
		handle: async (request) => {
			request.signal.addEventListener('abort', () => aborted.resolve(), { once: true });
			entered.resolve();
			await release.promise;
			finished.resolve();

			return new Response('late');
		},
	});

	lifecycle.register(
		'tracing',
		() => {
			phases.push('flush');
		},
		'flush',
	);
	lifecycle.register(
		'database',
		() => {
			phases.push('close');
		},
		'close',
	);
	const controller = new AbortController();

	const response = fetch(server.url, { signal: controller.signal }).catch(() => undefined);

	try {
		await bounded(entered.promise, 'admission');
		const shutdown = lifecycle.shutdown();

		controller.abort();
		await bounded(aborted.promise, 'server observed disconnect');
		const result = await bounded(shutdown, 'hard deadline');

		expect(result.successful).toBe(false);
		expect(result.timedOut).toBe(true);
		expect(result.errors.some((entry) => entry.name === 'deadline')).toBe(true);
		expect(phases).toEqual([]);
		release.resolve();
		await bounded(finished.promise, 'late work');
		await new Promise<void>((resolve) => setImmediate(resolve));
		expect(phases).toEqual([]);
	} finally {
		release.resolve();
		controller.abort();
		await response;
		await server.stop(true);
	}
});

test('a disconnected peer does not mask flush or close failures', async () => {
	const lifecycle = new LifecycleCoordinator({ timeoutMs: 1000 });

	const entered = deferred(),
		aborted = deferred(),
		release = deferred();

	const flushFailure = new Error('trace flush failed');

	const closeFailure = new Error('infrastructure close failed');

	const logging = spyOn(console, 'error').mockImplementation(() => {});

	const phases: string[] = [];

	const server = createWebServer({
		port: 0,
		native: { hostname: '127.0.0.1' },
		lifecycle,
		handle: async (request) => {
			request.signal.addEventListener('abort', () => aborted.resolve(), { once: true });
			entered.resolve();
			await release.promise;

			return new Response('finished');
		},
	});

	lifecycle.register(
		'tracing',
		() => {
			phases.push('flush');

			throw flushFailure;
		},
		'flush',
	);
	lifecycle.register(
		'infrastructure',
		() => {
			phases.push('close');

			throw closeFailure;
		},
		'close',
	);
	lifecycle.register(
		'later-close',
		() => {
			phases.push('later-close');
		},
		'close',
	);
	const controller = new AbortController();

	const response = fetch(server.url, { signal: controller.signal }).catch(() => undefined);

	try {
		await bounded(entered.promise, 'admission');
		const shutdown = lifecycle.shutdown();

		controller.abort();
		await bounded(aborted.promise, 'server observed disconnect');
		release.resolve();
		const result = await bounded(shutdown, 'failed cleanup');

		expect(result.successful).toBe(false);
		expect(result.timedOut).toBe(false);
		expect(result.errors.map((entry) => [entry.phase, entry.error])).toEqual([
			['flush', flushFailure],
			['close', closeFailure],
		]);
		expect(result.errors[0]?.error).toBe(flushFailure);
		expect(result.errors[1]?.error).toBe(closeFailure);
		expect(phases).toEqual(['flush', 'close', 'later-close']);
	} finally {
		release.resolve();
		controller.abort();
		await response;
		await server.stop(true);
		logging.mockRestore();
	}
});
