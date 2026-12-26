import { expect, spyOn, test } from 'bun:test';
import assert from 'node:assert/strict';

import type { Server } from 'bun';

import { webServerResource } from '../../src/bootstrap/web/server';
import { createApplication } from '../../src/core/runtime/application';

function owner(port: number, native: { hostname: string } = { hostname: '127.0.0.1' }) {
	return createApplication({
		providers: [],
		transports: [
			{
				name: 'test.http',
				async setup(scope) {
					await scope.acquire(
						webServerResource({ port, native, routes: { '/': () => new Response('owned') } }),
					);
				},
			},
		],
	});
}

// Capture the actual port-zero listener. Reserving and releasing a port before
// startup allowed another listener (even the test's own) to take it.
function captureListener(beforeStop?: (server: Server<unknown>, force?: boolean) => Promise<void>) {
	const serve = Bun.serve;

	let server: Server<unknown> | undefined;

	let restore: (() => void) | undefined;

	const listen = spyOn(Bun, 'serve').mockImplementation((options) => {
		listen.mockRestore();
		const instance = serve(options);

		server = instance;

		if (beforeStop) {
			const original = instance.stop.bind(instance);

			const stop = spyOn(instance, 'stop').mockImplementation(async (force) => {
				await beforeStop(instance, force);
				await original(force);
			});

			restore = () => stop.mockRestore();
		}

		return instance;
	});

	return {
		get server() {
			assert.ok(server);

			return server;
		},

		async close() {
			listen.mockRestore();
			restore?.();
			await server?.stop(true);
		},
	};
}

function registrationFault(error: unknown) {
	const original = Map.prototype.set;

	return spyOn(Map.prototype, 'set').mockImplementation(function (
		this: Map<unknown, unknown>,
		key: unknown,
		value: unknown,
	) {
		if (key === 'stop' && Array.isArray(value) && typeof value[0] === 'function') {
			throw error;
		}

		return original.call(this, key, value);
	});
}

function thrown(work: () => Promise<unknown>): Promise<unknown> {
	return work().then(
		() => {
			throw new Error('Expected startup rejection');
		},
		(error) => error,
	);
}

test('occupied native listen preserves original rejection and discharges only the failed acquisition', async () => {
	const incumbent = Bun.serve({
		hostname: '127.0.0.1',
		port: 0,
		fetch: () => new Response('incumbent'),
	});

	assert.ok(incumbent.port);
	const app = owner(incumbent.port);

	try {
		const error = await thrown(() => app.start());

		expect(Object.getOwnPropertyDescriptor(error, 'code')?.value).toBe('EADDRINUSE');
		expect(Object.getOwnPropertyDescriptor(error, 'syscall')?.value).toBe('listen');
		expect(Reflect.get(Object(error), 'message')).toMatch(
			/^Cannot listen on 127\.0\.0\.1:\d+: .*\. Stop what uses the port, or set PORT\.$/s,
		);
		const result = await app.stop();

		expect(result.successful).toBe(true);
		expect(result.snapshot.retainedResources).toEqual([]);
		expect(result.snapshot.errors.find((row) => row.code === 'ACQUISITION_FAILED')?.error).toBe(
			error,
		);
		expect(await (await fetch(incumbent.url)).text()).toBe('incumbent');
	} finally {
		await app.stop();
		await incumbent.stop(true);
	}
});

test('healthy owned HTTP acquisition closes its actual listener', async () => {
	const app = owner(0);

	const listener = captureListener();

	try {
		await app.start();
		const port = listener.server.port;

		assert.ok(port);

		expect(await (await fetch(`http://127.0.0.1:${port}`)).text()).toBe('owned');
		expect((await app.stop()).successful).toBe(true);
		await expect(
			fetch(`http://127.0.0.1:${port}`, { signal: AbortSignal.timeout(2000) }),
		).rejects.toThrow();
		const replacement = Bun.serve({
			hostname: '127.0.0.1',
			port,
			fetch: () => new Response('replacement'),
		});

		await replacement.stop(true);
	} finally {
		await app.stop();
		await listener.close();
	}
});

test('pre-acquisition configuration getter with spoofed native data stays unknown', async () => {
	const error = Object.assign(new Error('configuration failed'), {
		code: 'EADDRINUSE',
		syscall: 'listen',
	});

	const app = owner(0, {
		get hostname(): string {
			throw error;
		},
	});

	expect(await thrown(() => app.start())).toBe(error);
	const result = await app.stop();

	expect(result.successful).toBe(false);
	expect(result.snapshot.retainedResources).toContain('http.server');
	expect(
		result.snapshot.errors.find((row) => row.code === 'ACQUISITION_OUTCOME_UNKNOWN')?.error,
	).toBe(error);
});

test('ambiguous native failures stay unknown without reading error accessors', async () => {
	let reads = 0;

	const accessors = Object.defineProperties(new Error('native accessor error'), {
		code: {
			get() {
				reads++;

				return 'EADDRINUSE';
			},
		},
		syscall: {
			get() {
				reads++;

				return 'listen';
			},
		},
	});

	const wrongSyscall = Object.assign(new Error('ambiguous native error'), {
		code: 'EADDRINUSE',
		syscall: 'connect',
	});

	for (const error of [accessors, wrongSyscall]) {
		const native = spyOn(Bun, 'serve').mockImplementation(() => {
			throw error;
		});

		const app = owner(0);

		try {
			expect(await thrown(() => app.start())).toBe(error);
			const result = await app.stop();

			expect(result.successful).toBe(false);
			expect(result.snapshot.retainedResources).toContain('http.server');
			expect(
				result.snapshot.errors.find((row) => row.code === 'ACQUISITION_OUTCOME_UNKNOWN')?.error,
			).toBe(error);
		} finally {
			native.mockRestore();
		}
	}

	expect(reads).toBe(0);
});

test('actual nested websocket and TLS getters cannot spoof a proven native bind failure', async () => {
	for (const kind of ['websocket.message', 'tls.key', 'tls.cert'] as const) {
		const error = Object.assign(new Error(`nested ${kind}`), {
			code: 'EADDRINUSE',
			syscall: 'listen',
		});

		let reads = 0;

		const native: Record<string, unknown> = { hostname: '127.0.0.1' };

		const nested: Record<string, unknown> = {};

		const [field, property] = kind.split('.');

		assert.ok(field && property);
		Object.defineProperty(nested, property, {
			enumerable: true,
			get() {
				reads++;
				throw error;
			},
		});
		native[field] = nested;
		const app = owner(0, native as { hostname: string });

		expect(await thrown(() => app.start())).toBe(error);
		expect(reads).toBe(1);
		const result = await app.stop();

		expect(result.successful).toBe(false);
		expect(result.snapshot.retainedResources).toContain('http.server');
		expect(
			result.snapshot.errors.find((row) => row.code === 'ACQUISITION_OUTCOME_UNKNOWN')?.error,
		).toBe(error);
	}
});

test('nonprimitive native options conservatively retain a genuine listen conflict', async () => {
	const incumbent = Bun.serve({
		hostname: '127.0.0.1',
		port: 0,
		fetch: () => new Response('incumbent'),
	});

	assert.ok(incumbent.port);
	const resource = webServerResource({
		port: incumbent.port,
		native: { hostname: '127.0.0.1', websocket: { message() {} } },
	});

	try {
		const error = await thrown(async () => resource.open(new AbortController().signal));

		expect(Object.getOwnPropertyDescriptor(error, 'code')?.value).toBe('EADDRINUSE');
		expect(await (await fetch(incumbent.url)).text()).toBe('incumbent');
	} finally {
		await incumbent.stop(true);
	}
});

test('actual port coercion cannot spoof a proven native listen conflict', async () => {
	const error = Object.assign(new Error('port coercion failed'), {
		code: 'EADDRINUSE',
		syscall: 'listen',
	});

	let reads = 0;

	const port = {
		valueOf() {
			reads++;
			throw error;
		},
	};

	const app = owner(port as unknown as number);

	expect(await thrown(() => app.start())).toBe(error);
	expect(reads).toBe(1);
	const result = await app.stop();

	expect(result.successful).toBe(false);
	expect(result.snapshot.retainedResources).toContain('http.server');
	expect(
		result.snapshot.errors.find((row) => row.code === 'ACQUISITION_OUTCOME_UNKNOWN')?.error,
	).toBe(error);
});

test('post-acquisition registration failure waits for exact native close before cleaned outcome', async () => {
	const registrationError = new Error('registration failed');

	const resource = webServerResource({ port: 0, native: { hostname: '127.0.0.1' } });

	let release!: () => void;

	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});

	let closed: Server<unknown> | undefined;

	const listener = captureListener(async (server) => {
		closed = server;
		await gate;
	});

	const fault = registrationFault(registrationError);

	let settled = false;

	const pending = Promise.resolve(resource.open(new AbortController().signal)).then((value) => {
		settled = true;

		return value;
	});

	try {
		await Promise.resolve();
		expect(closed).toBe(listener.server);
		const port = listener.server.port;

		assert.ok(port);
		expect(settled).toBe(false);
		release();
		const outcome = await pending;

		expect(outcome).toEqual({ ok: false, error: registrationError, disposition: 'cleaned' });
		fault.mockRestore();

		const replacement = Bun.serve({ hostname: '127.0.0.1', port, fetch: () => new Response() });

		await replacement.stop(true);
	} finally {
		release();
		await Promise.allSettled([pending]);
		fault.mockRestore();
		await listener.close();
	}
});

test('post-acquisition close failure keeps original and cleanup errors with unknown ownership', async () => {
	const registrationError = new Error('registration failed');

	const cleanupError = new Error('native close failed');

	const listener = captureListener(async () => {
		throw cleanupError;
	});

	const fault = registrationFault(registrationError);

	const app = owner(0);

	try {
		const error = await thrown(() => app.start());

		expect(error).toBeInstanceOf(AggregateError);
		expect((error as AggregateError).errors).toContain(registrationError);
		expect((error as AggregateError).errors).toContain(cleanupError);
		const result = await app.stop();

		expect(result.successful).toBe(false);
		expect(result.snapshot.retainedResources).toContain('http.server');
		expect(result.snapshot.errors.find((row) => row.code === 'ACQUISITION_FAILED')?.error).toBe(
			registrationError,
		);
		expect(result.snapshot.errors.find((row) => row.kind === 'cleanup')?.error).toBe(cleanupError);
	} finally {
		fault.mockRestore();
		await listener.close();
	}
});

test('a failed graceful native stop is reported by the drain phase, not as an unhandled rejection', async () => {
	const stopError = new Error('native graceful stop failed');

	let acquired: Server<unknown> | undefined;

	const listener = captureListener(async (server, force) => {
		if (!force) {
			acquired = server;
			throw stopError;
		}
	});

	const app = owner(0);

	try {
		await app.start();
		const result = await app.stop();

		expect(acquired).toBe(listener.server);
		expect(result.successful).toBe(false);
		expect(result.snapshot.errors.map((row) => row.error)).toContain(stopError);
	} finally {
		await listener.close();
	}
});
