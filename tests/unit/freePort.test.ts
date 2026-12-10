import { afterEach, describe, expect, test } from 'bun:test';

import { bootOnFreePort, bootstrapOnFreePort, isListenConflict } from '../helpers/freePort.ts';

const originalAppUrl = process.env.APP_URL;

afterEach(() => {
	if (originalAppUrl === undefined) {
		delete process.env.APP_URL;
	} else {
		process.env.APP_URL = originalAppUrl;
	}
});

function listenConflict(): Error {
	return Object.assign(new Error('Failed to start server. Is port in use?'), {
		code: 'EADDRINUSE',
		syscall: 'listen',
	});
}

describe('bootOnFreePort', () => {
	test('boots on the probed port with APP_URL set to its origin', async () => {
		const result = await bootOnFreePort(async (port, origin) => {
			expect(process.env.APP_URL).toBe(origin);

			const server = Bun.serve({ hostname: '127.0.0.1', port, fetch: () => new Response('ok') });

			try {
				return await (await fetch(origin)).text();
			} finally {
				await server.stop(true);
			}
		});

		expect(result.value).toBe('ok');
		expect(result.origin).toBe(`http://127.0.0.1:${result.port}`);
	});

	test('retries with a fresh port when another process took the probed one', async () => {
		const tried: number[] = [];

		const result = await bootOnFreePort(async (port) => {
			tried.push(port);

			if (tried.length === 1) {
				// The real race: someone binds the port between the probe and the boot.
				const thief = Bun.serve({ hostname: '127.0.0.1', port, fetch: () => new Response(null) });

				try {
					Bun.serve({ hostname: '127.0.0.1', port, fetch: () => new Response(null) });
				} finally {
					await thief.stop(true);
				}
			}

			return 'booted';
		});

		expect(result.value).toBe('booted');
		expect(tried).toHaveLength(2);
	});

	test('gives up after the last attempt and rethrows the conflict', async () => {
		let calls = 0;

		const failing = bootOnFreePort(async () => {
			calls += 1;
			throw listenConflict();
		}, 3);

		await expect(failing).rejects.toMatchObject({ code: 'EADDRINUSE' });
		expect(calls).toBe(3);
	});

	test('does not retry other boot failures', async () => {
		let calls = 0;

		const failing = bootOnFreePort(async () => {
			calls += 1;
			throw new Error('migration failed');
		});

		await expect(failing).rejects.toThrow('migration failed');
		expect(calls).toBe(1);
	});
});

describe('bootstrapOnFreePort', () => {
	test('fills in server.port, keeps the other options and retries a taken port', async () => {
		const seen: Array<{ mode: unknown; server: { port: number; native?: unknown } }> = [];

		const booted = await bootstrapOnFreePort(
			async (options: { mode?: unknown; server: { port: number; native?: unknown } }) => {
				seen.push({ mode: options.mode, server: options.server });

				if (seen.length === 1) {
					throw listenConflict();
				}

				return { port: options.server.port };
			},
			{ mode: 'http', server: { native: { hostname: '127.0.0.1' } } },
		);

		expect(seen).toHaveLength(2);
		expect(seen[1]).toEqual({
			mode: 'http',
			server: { native: { hostname: '127.0.0.1' }, port: booted.port },
		});
		expect(process.env.APP_URL).toBe(`http://127.0.0.1:${booted.port}`);
	});
});

describe('isListenConflict', () => {
	test('matches only an EADDRINUSE listen error', () => {
		expect(isListenConflict(listenConflict())).toBe(true);
		expect(isListenConflict(Object.assign(new Error('x'), { code: 'EADDRINUSE' }))).toBe(false);
		expect(
			isListenConflict(Object.assign(new Error('x'), { code: 'ECONNREFUSED', syscall: 'listen' })),
		).toBe(false);
		expect(isListenConflict('EADDRINUSE')).toBe(false);
		expect(isListenConflict(null)).toBe(false);
	});
});
