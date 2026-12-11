import { afterEach, describe, expect, test } from 'bun:test';

import { shellCommand } from '../../../src/cli/commands/shell';
import { restoreEnvVar } from '../../helpers/restoreEnv';

const previousShell = process.env.SHELL;

const previousExitCode = process.exitCode;

afterEach(() => {
	restoreEnvVar('SHELL', previousShell);
	process.exitCode = previousExitCode ?? 0;
});

describe('shellCommand', () => {
	test('runs the trimmed $SHELL in a terminal and reports its exit code', async () => {
		process.env.SHELL = '  /bin/false  ';
		await shellCommand();
		expect(process.exitCode).toBe(1);

		process.env.SHELL = '/bin/true';
		await shellCommand();
		expect(process.exitCode).toBe(0);
	});
});
