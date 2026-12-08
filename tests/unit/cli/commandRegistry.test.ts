import { describe, expect, test } from 'bun:test';

import * as openapiCheck from '../../../src/cli/commands/openapiCheck';
import * as openapiGenerate from '../../../src/cli/commands/openapiGenerate';
import * as openapiValidate from '../../../src/cli/commands/openapiValidate';
import * as queueFailed from '../../../src/cli/commands/queueFailed';
import * as scheduleInstall from '../../../src/cli/commands/scheduleInstall';
import * as scheduleUninstall from '../../../src/cli/commands/scheduleUninstall';
import { commands } from '../../../src/cli/register';

async function load(name: string): Promise<unknown> {
	const loader = commands[name];

	if (!loader) {
		throw new Error(`Missing ${name} registration`);
	}

	return loader();
}

describe('repository CLI command registry', () => {
	test('every registered command lazily resolves to a command function', async () => {
		for (const name of Object.keys(commands)) {
			expect(typeof (await load(name))).toBe('function');
		}
	});

	test('multi-line registrations resolve to the exact command module exports', async () => {
		expect(await load('queue:failed')).toBe(queueFailed.queueFailedCommand);
		expect(await load('queue:retry')).toBe(queueFailed.queueRetryCommand);
		expect(await load('queue:flush-failed')).toBe(queueFailed.queueFlushFailedCommand);
		expect(await load('openapi:generate')).toBe(openapiGenerate.openapiGenerateCommand);
		expect(await load('openapi:validate')).toBe(openapiValidate.openapiValidateCommand);
		expect(await load('openapi:check')).toBe(openapiCheck.openapiCheckCommand);
		expect(await load('schedule:install')).toBe(scheduleInstall.scheduleInstallCommand);
		expect(await load('schedule:uninstall')).toBe(scheduleUninstall.scheduleUninstallCommand);
	});
});
