import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { runCli } from '../../../packages/strata-cli/src/runCli';

import { captureConsole } from './helpers';

let root = '';

let output: ReturnType<typeof captureConsole>;

beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), 'strata-cli-failures-'));
	output = captureConsole();
});

afterEach(async () => {
	output.restore();
	process.exitCode = 0;
	await rm(root, { recursive: true, force: true });
});

/** A project whose command registry is `source`. */
async function registry(source: string) {
	await writeFile(
		join(root, 'strata.config.ts'),
		'export default { commands: "./commands.ts" };\n',
	);
	await writeFile(join(root, 'commands.ts'), source);
}

const run = (...argv: string[]) => runCli({ cwd: root, argv, exitProcess: false });

test('a failure before the command runs is printed in full only with --verbose', async () => {
	await registry('export const commands = { migrate: { description: "mine\\u001b[2J" } };\n');

	expect(await run('mine')).toBe(1);
	expect(output.errors.at(-1)).toBe(
		'Application command "migrate" conflicts with a built-in Strata command. Rename the application command.',
	);
	expect(await run('mine', '--verbose')).toBe(1);
	// The stack, which the short form leaves out.
	expect(output.errors.at(-1)).toContain('\n      at ');
});

test('a registry entry without a definition, and a reserved contract, are refused', async () => {
	await registry('export const commands = { broken: undefined };\n');
	expect(await run('broken')).toBe(1);
	expect(output.errors.at(-1)).toBe('Missing application command definition for "broken".');

	await registry('export const commands = {};\n');
	expect(
		await runCli({
			cwd: root,
			argv: ['help'],
			contracts: { migrate: { description: 'mine' } },
			exitProcess: false,
		}),
	).toBe(1);
	expect(output.errors.at(-1)).toBe(
		'Command "migrate" is reserved by Strata. Choose a different name.',
	);
});

test('a failing migrate --test is presented though the TEST_ databases are unset', async () => {
	await writeFile(join(root, 'strata.config.ts'), 'export default {};\n');
	const settings = ['TEST_DATABASE_URL', 'TEST_MIGRATION_DATABASE_URL'] as const;

	const previous = settings.map((name) => process.env[name]);

	for (const name of settings) {
		delete process.env[name];
	}

	try {
		const code = await runCli({
			cwd: root,
			argv: ['migrate', '--test'],
			commands: {
				migrate: async () => async () => {
					throw new Error('the handler failed');
				},
			},
			allowBuiltinOverrides: true,
			exitProcess: false,
		});

		expect(code).toBe(1);
		expect(output.errors.at(-1)).toBe('the handler failed');
	} finally {
		for (const [index, name] of settings.entries()) {
			if (previous[index] !== undefined) {
				process.env[name] = previous[index];
			}
		}
	}
});
