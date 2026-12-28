import { expect, spyOn, test } from 'bun:test';
import assert from 'node:assert/strict';

import type { Server } from 'bun';

import { webServerResource } from '../../src/bootstrap/web/server';
import { createApplication } from '../../src/core/runtime/application';
import { serverOptions } from '../helpers/openServer';

function owner(port: number) {
	return createApplication({
		providers: [],
		transports: [
			{
				name: 'test.http',
				async setup(scope) {
					await scope.acquire(
						webServerResource(
							serverOptions({ port, routes: { '/': () => new Response('owned') } }),
						),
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
