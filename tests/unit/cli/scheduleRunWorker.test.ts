import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test';

import { restoreEnvVar } from '../../helpers/restoreEnv';

import { captureConsole } from './helpers';

// Replace only the application boot so the real schedule:run command and cron worker entrypoint run.
const envelopes: Array<{ kind: string; metadata?: { taskName?: string } }> = [];

let stopResult = { successful: true };

let boots = 0;

let stops = 0;

const previousSiemExport = process.env.FEATURE_SIEM_EXPORT;

const previousCoordination = process.env.SCHEDULER_COORDINATION;

beforeAll(() => {
	process.env.FEATURE_SIEM_EXPORT = 'false';
	process.env.SCHEDULER_COORDINATION = 'single-runner';
	mock.module('../../../src/cli/commands/queueApplication', () => ({
		bootQueueApplication: async (withWorker: boolean) => {
			expect(withWorker).toBe(false);
			boots++;

			return {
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
		expect(output.logs).toContain('Running scheduled task: heartbeat');
		expect(envelopes.map((envelope) => [envelope.kind, envelope.metadata?.taskName])).toEqual([
			['job', 'heartbeat'],
			['job', 'audit-export'],
		]);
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
});
