import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { runCli } from '#cli/runCli';

import { captureConsole, replaceHandlers } from './helpers';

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

/** A project whose src/commands holds `source`. */
async function commandFile(source: string) {
	await mkdir(join(root, 'src/commands'), { recursive: true });
	await writeFile(join(root, 'src/commands/Mine.ts'), source);
}

const run = (...argv: string[]) => runCli(argv, { cwd: root });

test('a failure before the command runs is printed in full only with --verbose', async () => {
	await commandFile(
		'export default { name: "migrate", description: "mine\\u001b[2J", run() {} };\n',
	);

	expect(await run('mine')).toBe(1);
	expect(output.errors.at(-1)).toBe(
		'Application command "migrate" in src/commands/Mine.ts conflicts with a built-in Strata command. Rename the application command.',
	);
	expect(await run('mine', '--verbose')).toBe(1);
	// The stack, which the short form leaves out.
	expect(output.errors.at(-1)).toContain('\n      at ');
});

test('a failing migrate --test is presented though the TEST_ databases are unset', async () => {
	const settings = ['TEST_DATABASE_URL', 'TEST_MIGRATION_DATABASE_URL'] as const;

	const previous = settings.map((name) => process.env[name]);

	for (const name of settings) {
		delete process.env[name];
	}

	const replaced = replaceHandlers({
		migrate: async () => async () => {
			throw new Error('the handler failed');
		},
	});

	try {
		expect(await run('migrate', '--test')).toBe(1);
		expect(output.errors.at(-1)).toBe('the handler failed');
	} finally {
		replaced.mockRestore();

		for (const [index, name] of settings.entries()) {
			if (previous[index] !== undefined) {
				process.env[name] = previous[index];
			}
		}
	}
});
