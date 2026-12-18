import { afterAll, beforeAll, describe, expect, mock, spyOn, test } from 'bun:test';

import { LifecycleCoordinator } from '@getstrata/core/lifecycle/gracefulShutdown';

import { restoreEnvVar } from '../../helpers/restoreEnv';

import { captureConsole } from './helpers';

// Replace only the application boot so the real schedule:run command and cron worker entrypoint run.
const envelopes: Array<{ kind: string; metadata?: { taskName?: string } }> = [];

let stopResult = { successful: true };

let boots = 0;

let stops = 0;

let hungBoot: ReturnType<typeof Promise.withResolvers<never>> | undefined;

const previousSiemExport = process.env.FEATURE_SIEM_EXPORT;

const previousCoordination = process.env.SCHEDULER_COORDINATION;

beforeAll(() => {
	process.env.FEATURE_SIEM_EXPORT = 'false';
	process.env.SCHEDULER_COORDINATION = 'single-runner';
	mock.module('../../../src/cli/commands/queueApplication', () => ({
		bootQueueApplication: async (withWorker: boolean) => {
			if (hungBoot) {
				return hungBoot.promise;
			}

			expect(withWorker).toBe(false);
			boots++;

			return {
				auditExport: async () => 0,
				context: {
					invoke: async (
						envelope: { kind: string; metadata?: { taskName?: string } },
						work: () => unknown,
					) => {
						envelopes.push(envelope);

						return work();
					},
				},
				application: {
					stop: async () => {
						stops++;

						return stopResult;
					},
				},
			};
		},
	}));
});

afterAll(() => {
	mock.restore();
	restoreEnvVar('FEATURE_SIEM_EXPORT', previousSiemExport);
	restoreEnvVar('SCHEDULER_COORDINATION', previousCoordination);
});

describe('schedule:run cron worker', () => {
	test('importing the worker entrypoint runs one schedule pass in the booted application', async () => {
		const output = captureConsole();

		try {
			await import('../../../src/cli/cron/scheduleRunWorker.ts');
		} finally {
			output.restore();
		}

		expect(boots).toBe(1);
		expect(stops).toBe(1);
		expect(output.logs.some((line) => line.includes('Running scheduled task:'))).toBe(false);
		expect(envelopes).toEqual([]);
	});

	test('an unclean application shutdown fails the schedule command', async () => {
		const { scheduleRunCommand } = await import('../../../src/cli/commands/scheduleRun.ts');

		stopResult = { successful: false };
		const output = captureConsole();

		let failure: unknown;

		try {
			await scheduleRunCommand();
		} catch (error) {
			failure = error;
		} finally {
			output.restore();
		}

		expect(failure).toBeInstanceOf(AggregateError);
		expect((failure as AggregateError).message).toBe(
			'Scheduler startup/runtime or shutdown failed.',
		);
		expect((failure as AggregateError).errors.map((error: Error) => error.message)).toEqual([
			'Schedule application shutdown did not complete cleanly.',
		]);
	});

	test('queue and schedule internal entrypoints retain the configured shutdown budget during hung boot', async () => {
		const { queueWorkCommand } = await import('../../../src/cli/commands/queueWork.ts');

		const { scheduleRunCommand } = await import('../../../src/cli/commands/scheduleRun.ts');

		const previous = process.env.SHUTDOWN_TIMEOUT_MS;

		const timers = spyOn(globalThis, 'setTimeout');

		const register = LifecycleCoordinator.prototype.register;

		let installed: LifecycleCoordinator | undefined;

		const capture = spyOn(LifecycleCoordinator.prototype, 'register').mockImplementation(function (
			this: LifecycleCoordinator,
			...args
		) {
			installed = this;

			return register.apply(this, args);
		});

		try {
			process.env.SHUTDOWN_TIMEOUT_MS = '1234';
			for (const run of [queueWorkCommand, scheduleRunCommand]) {
				const boot = Promise.withResolvers<never>();

				hungBoot = boot;
				installed = undefined;
				timers.mockClear();
				const result = run().catch((error: unknown) => error);

				try {
					const coordinator = ((): LifecycleCoordinator | undefined => installed)();

					expect(coordinator).toBeInstanceOf(LifecycleCoordinator);

					if (!coordinator) {
						throw new Error('Worker boot did not install its lifecycle.');
					}

					const shutdown = coordinator.shutdown('SIGTERM');

					await Promise.resolve();
					const expire = timers.mock.calls.find((call) => call[1] === 1484)?.[0];

					expect(expire).toBeFunction();

					if (typeof expire === 'function') {
						Reflect.apply(expire, undefined, []);
					}

					expect(await shutdown).toMatchObject({ timedOut: true, successful: false });
				} finally {
					boot.reject(new Error('release hung worker boot'));
					await result;
				}
			}
		} finally {
			capture.mockRestore();
			timers.mockRestore();
			hungBoot = undefined;
			restoreEnvVar('SHUTDOWN_TIMEOUT_MS', previous);
		}
	});
});
