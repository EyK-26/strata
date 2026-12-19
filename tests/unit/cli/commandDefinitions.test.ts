import { expect, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
	cliCommands,
	COMMAND_DEFINITIONS,
	commandContract,
} from '../../../packages/strata-cli/src/commandDefinitions';

async function run(
	commands: ReturnType<typeof cliCommands>,
	name: string,
	...args: string[]
): Promise<void> {
	const load = commands[name];

	if (!load) {
		throw new Error(`${name} is not registered`);
	}

	await (
		await load()
	)(...args);
}

test('each command name is defined once, so no definition hides another', () => {
	const names = COMMAND_DEFINITIONS.map(({ name }) => name);

	expect(new Set(names).size).toBe(names.length);
	expect(commandContract('make:model', { 'make:model': { description: 'Replaced' } })).toEqual({
		description: 'Replaced',
	});
	expect(commandContract('make:model')?.description).toContain('Model class');
	expect(commandContract('custom:command')).toBeUndefined();
});

test('strata.config.ts entries register the commands that need them', () => {
	const root = '/app';

	expect(Object.keys(cliCommands({ root })).sort()).toEqual([
		'dev',
		'env:init',
		'run',
		'secrets:check',
		'start',
	]);
	expect(Object.keys(cliCommands({ root, migrate: '', fresh: '' })).sort()).toEqual([
		'dev',
		'env:init',
		'run',
		'secrets:check',
		'start',
	]);
	expect(
		Object.keys(
			cliCommands({
				root,
				migrate: '/app/migrate.ts',
				fresh: '/app/fresh.ts',
				migrateStatus: '/app/status.ts',
				rollback: '/app/rollback.ts',
				schedule: '/app/schedule.ts',
			}),
		).sort(),
	).toEqual([
		'dev',
		'env:init',
		'migrate',
		'migrate:fresh',
		'migrate:rollback',
		'migrate:status',
		'run',
		'secrets:check',
		'start',
	]);
});

test('the CLI handlers pass their arguments to the commands they wrap', async () => {
	const commands = cliCommands({ root: '/app', fresh: '/app/fresh.ts' });

	await expect(run(commands, 'dev')).rejects.toThrow('No server entry found.');
	await expect(run(commands, 'dev', '--seed')).rejects.toThrow('dev supports only --migrate.');
	await expect(run(commands, 'start')).rejects.toThrow('No server entry found.');
	await expect(run(commands, 'start', '--seed')).rejects.toThrow('start supports only --migrate.');
	await expect(run(commands, 'run')).rejects.toThrow('run requires a file path.');
	await expect(run(commands, 'migrate:fresh', '--force')).rejects.toThrow(
		'migrate:fresh supports only --seed.',
	);
});

test('migration status and rollback entries refuse extra arguments, check exports and close', async () => {
	const root = await mkdtemp(join(tmpdir(), 'strata-command-definitions-'));

	const empty = join(root, 'empty.ts');

	const failing = join(root, 'failing.ts');

	try {
		await writeFile(empty, 'export const unrelated = 1;');
		await writeFile(
			failing,
			`export const closed: string[] = [];
export async function status() { throw new Error("status failed"); }
export async function close() { closed.push("closed"); }`,
		);

		const missing = cliCommands({ root, migrateStatus: empty, rollback: empty });

		await expect(run(missing, 'migrate:status', 'extra')).rejects.toThrow(
			'migrate:status takes no arguments.',
		);
		await expect(run(missing, 'migrate:rollback', '--seed')).rejects.toThrow(
			'migrate:rollback takes no arguments other than --force.',
		);
		await expect(run(missing, 'migrate:status')).rejects.toThrow(`${empty} must export status().`);
		await expect(run(missing, 'migrate:rollback', '--force')).rejects.toThrow(
			`${empty} must export rollback().`,
		);

		await expect(
			run(cliCommands({ root, migrateStatus: failing }), 'migrate:status'),
		).rejects.toThrow('status failed');
		expect((await import(failing)).closed).toEqual(['closed']);
	} finally {
		await rm(root, { force: true, recursive: true });
	}
});
