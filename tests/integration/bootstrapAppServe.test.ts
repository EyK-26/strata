import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import assert from 'node:assert/strict';

import { collectProviders } from '@getstrata/bootstrap/context';
import type { ServiceProvider } from '@getstrata/bootstrap/contracts';
import { createDatabaseBindings } from '@getstrata/core/database/bindings';
import { REPEATED_SIGNAL_WINDOW_MS } from '@getstrata/core/lifecycle/gracefulShutdown';
import { Schedule } from '@getstrata/core/scheduler/schedule';

import App, { type AppOptions } from '../helpers/contextServer';
import { UNOPENED_POSTGRES } from '../helpers/isolatedPostgres';

async function unusedPort(): Promise<number> {
	const reservation = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response() });

	const port = reservation.port;

	assert.ok(port);
	await reservation.stop(true);

	return port;
}

function appOptions(port: number, overrides: Partial<AppOptions> = {}): AppOptions {
	return {
		port,
		native: { hostname: '127.0.0.1' },
		connection: 'main',
		definition: {
			providers: [],
			services: createDatabaseBindings({
				default: 'main',
				connections: { main: UNOPENED_POSTGRES },
			}),
		},
		...overrides,
	};
}

const running: App[] = [];

function track(app: App): App {
	running.push(app);

	return app;
}

afterEach(async () => {
	for (const app of running.splice(0)) {
		await app.stop();
	}
});

/** The signal listeners `serve()` installs, found by diffing against the ones present before. */
function addedListeners(signal: NodeJS.Signals, before: readonly unknown[]) {
	return process.listeners(signal).filter((listener) => !before.includes(listener));
}

describe('bootstrap App', () => {
	test('metrics authorization uses each app’s environment at construction', async () => {
		const token = crypto.randomUUID();

		const environment = {
			APP_ENV: 'test',
			DATABASE_URL: UNOPENED_POSTGRES.url,
			METRICS_TOKEN: token,
		};

		const port = await unusedPort();

		const first = track(new App(appOptions(port, { environment })));

		environment.METRICS_TOKEN = crypto.randomUUID();
		await first.serve();
		const secondPort = await unusedPort();

		const second = track(new App(appOptions(secondPort, { environment })));

		await second.serve();
		const scrape = async (target: number, bearer?: string) => {
			const response = await fetch(`http://127.0.0.1:${target}/metrics`, {
				headers: bearer ? { authorization: `Bearer ${bearer}` } : {},
			});

			await response.text();

			return response.status;
		};

		expect(await scrape(port)).toBe(404);
		expect(await scrape(port, token)).toBe(200);
		expect(await scrape(port, environment.METRICS_TOKEN)).toBe(404);
		expect(await scrape(secondPort, token)).toBe(404);
		expect(await scrape(secondPort, environment.METRICS_TOKEN)).toBe(200);
	});

	test('serve assembles framework routes behind the HTTP transport and stop releases the port', async () => {
		const port = await unusedPort();

		const app = track(new App(appOptions(port)));

		expect(app.application.state.phase).toBe('constructed');
		const startup = app.serve();

		expect(app.serve()).toBe(startup);
		await startup;
		expect(app.application.state.phase).toBe('ready');

		const missing = await fetch(`http://127.0.0.1:${port}/api/no-such-route`);

		expect(missing.status).toBe(404);
		expect(await missing.json()).toEqual({ error: 'Not Found' });

		const stopped = await app.stop();

		expect(stopped.successful).toBe(true);
		await expect(fetch(`http://127.0.0.1:${port}/api/no-such-route`)).rejects.toThrow();
	});

	test('explicit providers and scope providers run before the HTTP routes are built', async () => {
		const port = await unusedPort();

		const booted: string[] = [];

		const marker = (name: string): ServiceProvider => ({
			name,
			boot: () => {
				booted.push(name);
			},
		});

		const app = track(
			new App(
				appOptions(port, {
					providers: [...collectProviders([], process.env), marker('explicit')],
					providersFromScope: () => [marker('scoped')],
				}),
			),
		);

		await app.serve();
		expect(booted).toEqual(['explicit', 'scoped']);
		expect((await fetch(`http://127.0.0.1:${port}/api/none`)).status).toBe(404);
	});

	test('an optional in-process cron transport is owned by the same application', async () => {
		const port = await unusedPort();

		const app = track(
			new App(
				appOptions(port, {
					cron: {
						schedule: new Schedule(),
						options: { coordination: 'single-runner', redisUrl: '', namespace: 'test:app-cron' },
					},
				}),
			),
		);

		await app.serve();
		expect(app.application.state.phase).toBe('ready');
		expect((await app.shutdown()).successful).toBe(true);
		expect(app.application.state.phase).toBe('stopped');
	});

	test('a termination signal stops the application and exits with its shutdown outcome', async () => {
		const exit = spyOn(process, 'exit').mockImplementation((() => undefined) as never);

		try {
			// A second signal inside the repeated-signal window is the same group signal
			// arriving twice and is ignored; one after the window forces exit 1.
			for (const [failCleanup, repeatSignal, expectedCode] of [
				[false, false, 0],
				[true, false, 1],
				[false, 'within-window', 0],
				[false, 'after-window', 1],
			] as const) {
				let clock = 0;

				const before = process.listeners('SIGTERM');

				const port = await unusedPort();

				const failing: ServiceProvider = {
					name: 'test.failing-cleanup',
					register: ({ onCleanup }) => {
						onCleanup(() => {
							if (failCleanup) {
								throw new Error('cleanup failed');
							}
						});
					},
				};

				const app = new App(
					appOptions(port, {
						providers: [...collectProviders([], process.env), failing],
						signalClock: () => clock,
					}),
				);

				await app.serve();
				const [listener] = addedListeners('SIGTERM', before);

				assert.ok(listener);
				exit.mockClear();
				(listener as () => void)();

				if (repeatSignal === 'within-window') {
					clock = REPEATED_SIGNAL_WINDOW_MS - 1;
					(listener as () => void)();
					expect(exit.mock.calls).toEqual([]);
				}

				if (repeatSignal === 'after-window') {
					clock = REPEATED_SIGNAL_WINDOW_MS;
					(listener as () => void)();
					expect(exit.mock.calls).toEqual([[1]]);
					await app.application.completion;
				}

				while (exit.mock.calls.length === 0) {
					await Bun.sleep(5);
				}

				expect(exit.mock.calls).toEqual([[expectedCode]]);
				expect(app.application.state.phase).toBe(failCleanup ? 'failed' : 'stopped');
				// Shutdown uninstalled the signal handlers.
				expect(addedListeners('SIGTERM', before)).toEqual([]);
			}
		} finally {
			exit.mockRestore();
		}
	});
});
