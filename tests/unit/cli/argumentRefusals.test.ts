import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { ApplicationCommand } from '#bootstrap/contracts';
import * as loader from '#cli/loadApplication';
import { validateProjectCommand } from '#cli/projectCommands';
import { definitionChoices, discoverCommands } from '#cli/resolveApp';

import { runCommandLine } from '../../helpers/commandLine';
import { makePolicyCommand } from '../../helpers/scaffoldCommands';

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

test('a policy is refused a name that is only the suffix', async () => {
	await expect(makePolicyCommand('Policy')).rejects.toThrow('requires a resource policy name');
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
		await expect(runCommandLine({ root: workspace }, 'workspace:create', 'acme')).rejects.toThrow(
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
