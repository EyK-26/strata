import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { ApplicationCommand } from '@getstrata/bootstrap/contracts';

import {
	createWorkspaceCommand,
	resetMfaCommand,
} from '../../../packages/strata-cli/src/commands/accounts.ts';
import * as loader from '../../../packages/strata-cli/src/loadApplication';
import { validateProjectCommand } from '../../../packages/strata-cli/src/projectCommands.ts';
import {
	definitionChoices,
	discoverCommands,
} from '../../../packages/strata-cli/src/resolveApp.ts';
import { makePolicyCommand, makeViewCommand } from '../../../packages/strata-cli/src/scaffold';
import { scaffoldArguments } from '../../../packages/strata-cli/src/scaffold/scaffoldFile.ts';

/**
 * Handlers check their own arguments: programs call them without the command line that refuses
 * the same mistakes first.
 */

const original = process.cwd();

let workspace = '';

beforeEach(async () => {
	workspace = await mkdtemp(join(tmpdir(), 'strata-refusals-'));
	process.chdir(workspace);
});

afterEach(async () => {
	process.chdir(original);
	await rm(workspace, { force: true, recursive: true });
});

test('account commands take exactly one value', async () => {
	const app = { root: workspace };

	await expect(createWorkspaceCommand(app, [])).rejects.toThrow(
		'workspace:create takes one workspace slug.',
	);
	await expect(resetMfaCommand(app, [])).rejects.toThrow('auth:reset-mfa takes one account email.');
});

test('generators refuse what they cannot name a file after', async () => {
	await expect(makeViewCommand('tasks', 'index')).rejects.toThrow(
		'make:view accepts one view name.',
	);
	await expect(makePolicyCommand('Policy')).rejects.toThrow('requires a resource policy name');
	expect(() => scaffoldArguments('make:job', [])).toThrow('make:job requires a job name.');
	expect(() => scaffoldArguments('make:job', ['--force'])).toThrow('Unsupported make:job option.');
	expect(() => scaffoldArguments('make:job', ['a', 'b'])).toThrow(
		'make:job received too many arguments.',
	);
});

test.each([
	['a short letter used twice', { short: 'f' }, 'short form of --second'],
	['a short form that is not a letter', { short: '-' }, 'short form of --second'],
])('a project command with %s is refused', (_name, extra, message) => {
	const command: ApplicationCommand = {
		description: 'Sync.',
		options: {
			first: { type: 'boolean', short: 'f', description: 'First.' },
			second: { type: 'boolean', description: 'Second.', ...extra },
		},
		run() {},
	};

	expect(() => validateProjectCommand('sync', command)).toThrow(message);
});

test('a project command with an empty example is refused', () => {
	const command: ApplicationCommand = { description: 'Sync.', examples: [' '], run() {} };

	expect(() => validateProjectCommand('sync', command)).toThrow(
		'Examples are nonempty command lines.',
	);
});

test('a named export that is not a command is named in the refusal', async () => {
	await mkdir('src/commands', { recursive: true });
	await writeFile('src/commands/Broken.ts', "export default { name: 'broken' };\n");

	await expect(discoverCommands(workspace)).rejects.toThrow(
		'Invalid command "broken" in src/commands/Broken.ts',
	);
});

test('a project command without a description is refused', () => {
	const command: ApplicationCommand = { description: '', run() {} };

	expect(() => validateProjectCommand('sync', command)).toThrow('The description is missing.');
});

test('account commands of an application without auth say what it lacks', async () => {
	await mkdir('src', { recursive: true });
	const spy = spyOn(loader, 'loadApplication').mockResolvedValue({} as never);

	try {
		await expect(createWorkspaceCommand({ root: workspace }, ['acme'])).rejects.toThrow(
			'This application has no accounts: defineApplication has no auth.',
		);
	} finally {
		spy.mockRestore();
	}
});

test('an application definition without a default export says how to write one', async () => {
	await mkdir('src', { recursive: true });
	await writeFile('src/app.ts', 'export const app = 1;\n');

	await expect(definitionChoices(workspace)).rejects.toThrow('src/app.ts has no default export');
});
