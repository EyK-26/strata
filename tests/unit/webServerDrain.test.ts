import { expect, spyOn, test } from 'bun:test';
import { connect, type Socket } from 'node:net';

import { createWebServer, webServerResource } from '@getstrata/bootstrap/web/server';
import { LifecycleCoordinator } from '@getstrata/core/lifecycle/gracefulShutdown';
import {
	createTracingMiddleware,
	createTracingRuntime,
} from '@getstrata/core/tracing/tracingMiddleware';
import { InMemorySpanExporter } from '@opentelemetry/sdk-trace';

import { createApplication } from '../../src/core/runtime/application';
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

async function openRawRequest(port: number, head: string): Promise<Socket> {
	const socket = connect(port, '127.0.0.1');

	socket.on('error', () => {});
	socket.on('data', () => {});
	await new Promise<void>((resolve) => socket.once('connect', () => resolve()));
	socket.write(head);

	return socket;
}

const closeOf = (socket: Socket) =>
	new Promise<void>((resolve) => socket.once('close', () => resolve()));

test('a connection that never completes a request does not hold shutdown open', async () => {
	const lifecycle = new LifecycleCoordinator({ timeoutMs: 20_000 });

	const entered = deferred(),
		release = deferred();

	const server = createWebServer({
		port: 0,
		native: { hostname: '127.0.0.1' },
		lifecycle,
		idleConnectionGraceMs: 50,
		handle: async (request: Request) => {
			if (new URL(request.url).pathname === '/slow') {
				entered.resolve();
				await release.promise;
			}

			return new Response('finished');
		},
	});

	const idle = await openRawRequest(Number(server.port), 'GET / HTTP/1.1\r\nHo');

	const closed = closeOf(idle);

	try {
		const slow = fetch(`http://127.0.0.1:${server.port}/slow`);

		await bounded(entered.promise);

		const stopping = lifecycle.shutdown('SIGTERM');

		// Released only after the drain has started and a response has been refused.
		await bounded(fetch(`http://127.0.0.1:${server.port}/late`).catch(() => undefined));
		expect(idle.destroyed).toBeFalse();
		release.resolve();
		expect(await (await bounded(slow)).text()).toBe('finished');
		expect((await bounded(stopping, 'shutdown', 8000)).successful).toBeTrue();
		await bounded(closed);
	} finally {
		release.resolve();
		idle.destroy();
		await server.stop(true);
	}
}, 20_000);

test('a grace period that is not false or a non-negative number is refused', () => {
	for (const idleConnectionGraceMs of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
		expect(() => createWebServer({ port: 0, idleConnectionGraceMs })).toThrow(
			'Idle connection grace must be false or a non-negative number of ms.',
		);
	}
});

const stalledRequests = {
	'a body that stops arriving': 'POST /upload HTTP/1.1\r\nHost: x\r\nContent-Length: 10\r\n\r\nabc',
	'a response that never ends': 'GET /events HTTP/1.1\r\nHost: x\r\n\r\n',
};

function stallingHandler(entered: () => void) {
	return async (request: Request) => {
		if (request.method === 'POST') {
			entered();
			await request.text().catch(() => '');

			return new Response('received');
		}

		entered();

		return new Response(
			new ReadableStream({ start: (controller) => controller.enqueue('data: 1\n\n') }),
			{ headers: { 'content-type': 'text/event-stream' } },
		);
	};
}

for (const [name, head] of Object.entries(stalledRequests)) {
	test(`the coordinator deadline closes ${name}`, async () => {
		const lifecycle = new LifecycleCoordinator({ timeoutMs: 300 });

		const entered = deferred();

		const server = createWebServer({
			port: 0,
			native: { hostname: '127.0.0.1' },
			lifecycle,
			requestDeadlineMs: false,
			handle: stallingHandler(() => entered.resolve()),
		});

		const client = await openRawRequest(Number(server.port), head);

		const closed = closeOf(client);

		const log = spyOn(console, 'error').mockImplementation(() => {});

		try {
			await bounded(entered.promise);

			const result = await bounded(lifecycle.shutdown('SIGTERM'), 'shutdown', 5000);

			expect(result).toMatchObject({ successful: false, timedOut: true });
			await bounded(closed);
		} finally {
			log.mockRestore();
			client.destroy();
			await server.stop(true);
		}
	});

	test(`the application deadline closes ${name} on the generated transport`, async () => {
		const entered = deferred();

		let port = 0;

		const app = createApplication({
			providers: [],
			shutdownTimeoutMs: 300,
			logger: { warn() {} },
			transports: [
				{
					name: 'test.http',
					async setup(scope) {
						const server = await scope.acquire(
							webServerResource({
								port: 0,
								native: { hostname: '127.0.0.1' },
								requestDeadlineMs: false,
								handle: stallingHandler(() => entered.resolve()),
							}),
						);

						port = Number(server.port);
					},
				},
			],
		});

		await app.start();

		const client = await openRawRequest(port, head);

		const closed = closeOf(client);

		try {
			await bounded(entered.promise);

			const result = await bounded(app.stop(), 'stop', 5000);

			expect(result).toMatchObject({ successful: false, timedOut: true });
			await bounded(closed);
			// The forced close lets the owner finish releasing what it holds.
			expect((await bounded(app.completion, 'completion', 5000)).snapshot).toMatchObject({
				cleanup: 'clean',
				retainedResources: [],
			});
		} finally {
			client.destroy();
		}
	});
}

test('a deadline that passed before the transport was stopped still closes its connections', async () => {
	const entered = deferred();

	const resource = webServerResource({
		port: 0,
		native: { hostname: '127.0.0.1' },
		requestDeadlineMs: false,
		handle: stallingHandler(() => entered.resolve()),
	});

	const outcome = await resource.open(new AbortController().signal);

	if (!outcome.ok) {
		throw outcome.error;
	}

	const client = await openRawRequest(
		Number(outcome.value.port),
		stalledRequests['a response that never ends'],
	);

	const closed = closeOf(client);

	try {
		await bounded(entered.promise);
		const context = { signal: AbortSignal.abort(), reason: 'deadline' };

		await resource.stop?.(outcome.value, context);
		await bounded(closed);
		await bounded(Promise.resolve(resource.drain?.(outcome.value, context)));
	} finally {
		client.destroy();
		await outcome.value.stop(true);
	}
});

test('a forced close that fails is contained and leaves the drain pending', async () => {
	const resource = webServerResource({ port: 0, native: { hostname: '127.0.0.1' } });

	const outcome = await resource.open(new AbortController().signal);

	if (!outcome.ok) {
		throw outcome.error;
	}

	const server = outcome.value;

	const stop = server.stop.bind(server);

	const calls: (boolean | undefined)[] = [];

	server.stop = async (force) => {
		calls.push(force);

		if (force) {
			throw new Error('close failed');
		}

		return stop(false);
	};

	try {
		await resource.stop?.(server, { signal: AbortSignal.abort(), reason: 'deadline' });
		expect(calls).toEqual([true, false]);
	} finally {
		await stop(true);
	}
});
