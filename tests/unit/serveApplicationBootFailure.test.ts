import { expect, spyOn, test } from 'bun:test';

import { type BootstrappedApp, serveApplication } from '#bootstrap/application';
import { PersistenceError } from '#core/database/errors';

/**
 * The generated server entrypoint passes `exitOnFailure`: a boot failure prints its message,
 * without a stack or a source frame, and exits with status 1.
 */
async function failedBoot(failure: unknown): Promise<{ printed: string[]; codes: number[] }> {
	const errors = spyOn(console, 'error').mockImplementation(() => {});

	const codes: number[] = [];

	try {
		const rejected = await serveApplication(() => Promise.reject(failure), {
			exitOnFailure: true,
			exit: (code) => {
				codes.push(code);
			},
		}).catch((error: unknown) => error);

		expect(rejected).toBe(failure);

		return { printed: errors.mock.calls.map((call) => call.map(String).join(' ')), codes };
	} finally {
		errors.mockRestore();
	}
}

test('a boot failure prints only its message and exits 1', async () => {
	expect(await failedBoot(new Error('Production startup blocked: set DATABASE_URL.'))).toEqual({
		printed: ['Production startup blocked: set DATABASE_URL.'],
		codes: [1],
	});
});

test('a boot failure that collects others prints each message', async () => {
	expect(
		await failedBoot(new AggregateError([new Error('first'), 'second'], 'Boot failed.')),
	).toEqual({ printed: ['Boot failed.\n  - first\n  - second'], codes: [1] });
});

test('a boot that finds PostgreSQL without a free connection says what to change', async () => {
	const refused = Object.assign(new Error('too many connections for role "shop_runtime"'), {
		code: 'ERR_POSTGRES_SERVER_ERROR',
		errno: '53300',
	});

	const advice = 'PostgreSQL has no free connection. Lower DB_POOL_MAX or raise max_connections.';

	for (const [failure, printed] of [
		[refused, `${refused.message}\n${advice}`],
		[
			new PersistenceError('DATABASE_UNAVAILABLE', { cause: refused }),
			`Database is temporarily unavailable.\n${advice}`,
		],
		[
			new AggregateError([refused, new Error('second')], 'Boot failed.'),
			`Boot failed.\n  - ${refused.message}\n    ${advice}\n  - second`,
		],
	] as const) {
		expect(await failedBoot(failure)).toEqual({ printed: [printed], codes: [1] });
	}
});

test('a value without a string form still gets a message', async () => {
	const unprintable = {
		toString() {
			throw new Error('no string form');
		},
	};

	expect(await failedBoot(unprintable)).toEqual({
		printed: ['Unprintable boot failure.'],
		codes: [1],
	});
});

test('a server that did not start stops its application and reports it', async () => {
	let stopped = 0;

	const app = {
		application: {
			stop: async () => {
				stopped++;

				return { successful: true };
			},
		},
	} as unknown as BootstrappedApp;

	const errors = spyOn(console, 'error').mockImplementation(() => {});

	const codes: number[] = [];

	try {
		await expect(
			serveApplication(async () => app, { exitOnFailure: true, exit: (code) => codes.push(code) }),
		).rejects.toThrow('HTTP transport did not start.');
		expect(errors.mock.calls).toEqual([['HTTP transport did not start.']]);
	} finally {
		errors.mockRestore();
	}

	expect(stopped).toBe(1);
	expect(codes).toEqual([1]);
	// Without the option, the failure rejects and nothing is printed.
	await expect(serveApplication(async () => app)).rejects.toThrow('HTTP transport did not start.');
});

/** Run `serveApplication` over `server`, then remove the signal listeners it installed. */
async function served(server: unknown, config: Record<string, unknown>): Promise<unknown[][]> {
	const app = {
		server,
		config: { appUrl: 'http://localhost:3000', environment: 'local', ...config },
		application: { stop: async () => ({ successful: true }) },
	} as unknown as BootstrappedApp;

	const signals = ['SIGINT', 'SIGTERM'] as const;

	const before = signals.map((signal) => process.listeners(signal));

	const logs = spyOn(console, 'log').mockImplementation(() => {});

	try {
		await serveApplication(async () => app);

		return [...logs.mock.calls];
	} finally {
		logs.mockRestore();
		signals.forEach((signal, index) => {
			for (const listener of process.listeners(signal)) {
				if (!before[index]?.includes(listener)) {
					process.removeListener(signal, listener);
				}
			}
		});
	}
}

test('the start-up line names the interface really bound, not the hostname Bun reports', async () => {
	// Bun reports `localhost` for a server given no hostname, which listens on every interface.
	const server = Bun.serve({ port: 0, fetch: () => new Response() });

	try {
		expect(await served(server, {})).toEqual([
			[`Listening on 0.0.0.0:${server.port} (local, APP_URL http://localhost:3000)`],
		]);
	} finally {
		server.stop(true);
	}
});

test('only a supervised server tells its parent that it listens', async () => {
	const sent: unknown[] = [];

	const send = process.send;

	process.send = (message: unknown) => {
		sent.push(message);

		return true;
	};

	try {
		await served({ port: 1, hostname: '127.0.0.1' }, {});
		expect(sent).toEqual([]);
		await served({ port: 1, hostname: '127.0.0.1' }, { supervisorPid: process.ppid });
		expect(sent).toEqual([{ type: 'strata:ready' }]);
	} finally {
		process.send = send;
	}
});
