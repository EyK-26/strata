import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test';

import { restoreEnvVar } from '../../helpers/restoreEnv';

import { captureConsole } from './helpers';

// The preload owns the REPL process lifecycle; replace only the tinker context it receives.
const failure = new Error('tinker stop sentinel');

let stops = 0;

const context = {
	stop: async () => {
		stops++;
		throw failure;
	},
};

const assigned: unknown[] = [];

const previousTinker = process.env.STRATA_TINKER;

const previousAppName = process.env.APP_NAME;

const previousExitCode = process.exitCode;

beforeAll(() => {
	delete process.env.STRATA_TINKER;
	process.env.APP_NAME = 'Preload Probe';
	mock.module('../../../src/cli/commands/tinker', () => ({
		createTinkerContext: async () => context,
		assignTinkerGlobals: (value: unknown) => {
			assigned.push(value);
		},
	}));
});

afterAll(() => {
	mock.restore();
	restoreEnvVar('STRATA_TINKER', previousTinker);
	restoreEnvVar('APP_NAME', previousAppName);
	process.exitCode = previousExitCode ?? 0;
});

describe('tinker REPL preload', () => {
	test('assigns globals, owns shutdown signals and stops the context before exit', async () => {
		const exitListeners = process.listeners('beforeExit');

		const sigterm = process.listenerCount('SIGTERM');

		const output = captureConsole();

		try {
			await import('../../../src/cli/commands/tinkerPreload.ts');
		} finally {
			output.restore();
		}

		expect(assigned).toEqual([context]);
		expect(output.logs).toEqual([
			'Preload Probe tinker. Globals: application, invoke, container, dependencies, mailer(), storage()',
		]);
		expect(process.listenerCount('SIGTERM')).toBe(sigterm + 1);

		const added = process.listeners('beforeExit').filter((entry) => !exitListeners.includes(entry));

		expect(added).toHaveLength(1);
		const beforeExit = added[0] as (code: number) => void;

		process.removeListener('beforeExit', beforeExit);

		const errors = captureConsole();

		try {
			beforeExit(0);
			await Bun.sleep(0);
		} finally {
			errors.restore();
		}

		expect(process.listenerCount('SIGTERM')).toBe(sigterm);
		expect(stops).toBe(1);
		expect(errors.errors).toEqual([String(failure)]);
		expect(process.exitCode).toBe(1);
		process.exitCode = previousExitCode ?? 0;
	});
});
