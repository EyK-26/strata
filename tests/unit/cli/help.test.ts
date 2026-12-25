import { describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { COMMAND_DEFINITIONS } from '../../../packages/strata-cli/src/commandDefinitions';
import { listData, renderHelp, renderList } from '../../../packages/strata-cli/src/commands/help';
import { runCli } from '../../../packages/strata-cli/src/runCli';
import { scaffoldCommands } from '../../../packages/strata-cli/src/scaffold';
import { closest } from '../../../packages/strata-cli/src/suggest';
import type { CommandContracts } from '../../../packages/strata-cli/src/types';
import { commands, contracts } from '../../../src/cli/register';

import { writeFakeApplication } from './fakeApplication';
import { captureConsole, repoRoot } from './helpers';

const definitions: CommandContracts = Object.fromEntries(
	COMMAND_DEFINITIONS.map((definition) => [definition.name, definition]),
);

/** The names a rendered list shows, in order. */
const listedNames = (text: string) =>
	[...text.matchAll(/^ {2}([a-z][a-z0-9:-]*) {2,}/gm)].map(([, name]) => name ?? '');

async function withApp(
	files: Record<string, string>,
	check: (
		run: (...argv: string[]) => Promise<number>,
		output: ReturnType<typeof captureConsole>,
		root: string,
	) => Promise<void>,
) {
	const root = await mkdtemp(join(tmpdir(), 'strata-help-'));

	const output = captureConsole();

	try {
		await symlink(join(repoRoot, 'node_modules'), join(root, 'node_modules'), 'dir');

		for (const [path, content] of Object.entries(files)) {
			await mkdir(join(root, path, '..'), { recursive: true });
			await writeFile(join(root, path), content);
		}

		await check((...argv) => runCli({ cwd: root, argv, exitProcess: false }), output, root);
	} finally {
		output.restore();
		await rm(root, { force: true, recursive: true });
	}
}

const sentinel = 'throw new Error("describing a command must not import application entries");';

/** A generated application's entries, none of which may be imported to describe a command. */
const application = {
	'package.json': '{"name":"acme"}',
	'src/app.ts': `${sentinel}\nexport default { frontend: "react" };`,
	'resources/js/pages/home.tsx': sentinel,
	'src/db/seed.ts': sentinel,
};

/** Runs with the Redis queue's commands among the application's. */
async function withRedisQueue(run: () => Promise<void>): Promise<void> {
	const driver = process.env.QUEUE_DRIVER;

	process.env.QUEUE_DRIVER = 'redis';

	try {
		await run();
	} finally {
		if (driver === undefined) {
			delete process.env.QUEUE_DRIVER;
		} else {
			process.env.QUEUE_DRIVER = driver;
		}
	}
}

describe('list', () => {
	test('groups by namespace, the unnamed commands first under the application name', () =>
		withRedisQueue(() =>
			withApp(application, async (run, output) => {
				for (const argv of [[], ['list'], ['--help'], ['-h'], ['help']]) {
					expect(await run(...argv), argv.join(' ')).toBe(0);
				}

				expect(new Set(output.logs).size).toBe(1);
				const text = output.logs[0] ?? '';

				const lines = text.split('\n');

				const headings = lines
					.slice(2, lines.indexOf('', 2))
					.filter((line) => !line.startsWith(' '));

				expect(headings[0]).toBe('acme');
				expect(headings.slice(1)).toEqual([...headings.slice(1)].sort());
				expect(headings).toContain('make');
				expect(new Set(listedNames(text))).toEqual(new Set(Object.keys(definitions)));

				// One aligned column of descriptions.
				const starts = lines
					.filter((line) => /^ {2}\S+ {2,}/.test(line))
					.map((line) => /^ {2}\S+ +/.exec(line)?.[0].length);

				expect(new Set(starts).size).toBe(1);
			}),
		));

	test('shows one namespace, and suggests a near one for a mistyped namespace', () =>
		withRedisQueue(() =>
			withApp(application, async (run, output) => {
				expect(await run('list', 'make')).toBe(0);
				const names = listedNames(output.logs[0] ?? '');

				expect(new Set(names)).toEqual(new Set(Object.keys(scaffoldCommands)));
				expect(output.logs[0]).not.toContain('workers');

				expect(await run('list', 'mak')).toBe(1);
				expect(output.errors.at(-1)).toBe('No commands in the mak namespace. Did you mean make?');
				expect(await run('list', 'zzzzzz')).toBe(1);
				expect(output.errors.at(-1)).toBe('No commands in the zzzzzz namespace.');
			}),
		));

	test('--json prints the same data for tools', () =>
		withRedisQueue(() =>
			withApp(application, async (run, output) => {
				expect(await run('list', 'make', '--json')).toBe(0);
				const data = JSON.parse(output.logs[0] ?? '');

				expect(data.application).toBe('acme');
				expect(data.commands.map(({ name }: { name: string }) => name).sort()).toEqual(
					Object.keys(scaffoldCommands).sort(),
				);

				const model = data.commands.find(({ name }: { name: string }) => name === 'make:model');

				expect(model).toMatchObject({
					namespace: 'make',
					usage: 'bun strata make:model <Name> [options]',
					arguments: [{ name: 'Name', required: true, variadic: false }],
					guide: 'https://github.com/EyK-26/strata/blob/main/docs/GENERATORS.md',
				});
				expect(model.options).toContainEqual({
					name: 'all',
					syntax: '--all',
					short: 'a',
					required: false,
					description: 'Create a registered CRUD feature; takes only --fields.',
				});
			}),
		));

	test('--json marks required options and variadic arguments, and carries the notes', () => {
		const data = listData(definitions, { application: 'acme' });

		const named = (name: string) => data.commands.find((command) => command.name === name);

		expect(named('make:listener')?.options).toContainEqual(
			expect.objectContaining({ name: 'event', required: true }),
		);
		expect(named('outbox:replay')?.notes).toBe(definitions['outbox:replay']?.notes);
		expect(
			listData(
				{
					sync: {
						description: 'Sync.',
						arguments: [{ name: 'files', description: 'Files.', variadic: true }],
					},
				},
				{ application: 'acme' },
			).commands[0]?.arguments,
		).toEqual([{ name: 'files', description: 'Files.', required: true, variadic: true }]);
	});

	test('names the application strata-less without a package name', () =>
		withApp({ 'package.json': '{}' }, async (run, output) => {
			expect(await run('list')).toBe(0);
			expect(output.logs[0]).toContain('\napplication\n');
		}));

	test('one short line says where workers are explained', () => {
		const width = 100;

		const text = renderList(definitions, { application: 'acme', width });

		expect(text).toContain('bun strata help queue:work');
		expect(renderList({ dev: { description: 'Serve' } }, { application: 'acme' })).not.toContain(
			'workers',
		);

		for (const line of text.split('\n')) {
			expect(line.length).toBeLessThanOrEqual(width);
		}

		expect(renderList(definitions, { application: 'acme', width: 40 })).toContain('...');
	});

	test('lists the repository commands beside the published ones', async () => {
		const root = await mkdtemp(join(tmpdir(), 'strata-repository-help-'));

		const output = captureConsole();

		try {
			expect(
				await runCli({
					cwd: root,
					commands,
					allowBuiltinOverrides: true,
					contracts,
					argv: ['list'],
					exitProcess: false,
				}),
			).toBe(0);
		} finally {
			output.restore();
			await rm(root, { force: true, recursive: true });
		}

		expect(listedNames(output.logs[0] ?? '')).toEqual(
			expect.arrayContaining(['dev', 'rollback', 'seed', ...Object.keys(scaffoldCommands)]),
		);
	});

	test('a programmatic command without a definition is refused by name', async () => {
		const root = await mkdtemp(join(tmpdir(), 'strata-undescribed-'));

		const output = captureConsole();

		try {
			expect(
				await runCli({
					cwd: root,
					commands: { 'custom:command': async () => () => {} },
					argv: ['list'],
					exitProcess: false,
				}),
			).toBe(1);
			expect(output.errors.at(-1)).toContain('Command "custom:command" has no description.');
		} finally {
			output.restore();
			await rm(root, { force: true, recursive: true });
		}
	});
});

describe('help', () => {
	test('help <command> and --help print the definition without running or booting', () =>
		withApp(application, async (run, output) => {
			expect(await run('help', 'make:model')).toBe(0);
			expect(await run('make:model', '--help')).toBe(0);
			expect(output.logs[0]).toBe(output.logs[1] ?? '');

			const text = output.logs[0] ?? '';

			for (const expected of [
				'Create a model, optionally with its companion files',
				'Usage:\n  bun strata make:model <Name> [options]',
				'Arguments:\n  Name',
				'-a, --all',
				'--fields <name:type,...>',
				'(default: id)',
				'Examples:\n  bun strata make:model Product',
				'Guide:\n  https://github.com/EyK-26/strata/blob/main/docs/GENERATORS.md',
				'--verbose',
			]) {
				expect(text).toContain(expected);
			}

			expect(await run('migrate', '--help')).toBe(0);
			expect(output.logs[2]).toContain('--pretend');
			expect(await run('help', 'queue:work')).toBe(0);
			expect(output.logs[3]).toContain('Background workers are explicit');
			expect(await run('help', 'help')).toBe(0);
			expect(output.logs[4]).toContain('bun strata help [command]');
		}));

	test('every command has help', () =>
		withApp(application, async (run, output) => {
			for (const name of Object.keys(definitions)) {
				expect(await run('help', name), name).toBe(0);
				expect(output.logs.at(-1)).toContain(`bun strata ${name}`);
			}
		}));

	test('fits a narrow terminal and escapes what it prints', () => {
		const text = renderHelp(
			'x:y',
			{
				description: 'Bad \u001b[31m text\nsecond',
				arguments: [{ name: 'a', description: 'word '.repeat(30).trim() }],
				options: { limit: { type: 'boolean', optionalValue: true, description: 'n' } },
			},
			50,
		);

		expect(text).not.toContain('\u001b');
		expect(text).toContain('\\u001b[31m');
		expect(text).toContain('--limit[=<value>]');

		for (const line of text
			.split('\n')
			.filter((line) => line.startsWith('  a ') || /^ {6}word/.test(line))) {
			expect(line.length).toBeLessThanOrEqual(50);
		}

		const data = listData({ 'x:y': { description: 'Bad \u202e' } }, { application: 'a\u001b' });

		expect(JSON.stringify(data)).not.toContain('\u202e');
		expect(data.application).toBe('a\\u001b');
	});

	test('an unknown command suggests the nearest names and prints no stack', () =>
		withApp(application, async (run, output) => {
			for (const argv of [['mak:model'], ['help', 'mak:model'], ['--verbose', 'mak:model']]) {
				expect(await run(...argv)).toBe(1);
				expect(output.errors.at(-1)).toBe(
					'Unknown command: mak:model. Did you mean make:model?\nRun bun strata list to see every command.',
				);
			}

			expect(await run('make')).toBe(1);
			expect(output.errors.at(-1)).toContain('Run bun strata list make to see its commands.');
			expect(await run('nothing-like-it')).toBe(1);
			expect(output.errors.at(-1)).toBe(
				'Unknown command: nothing-like-it.\nRun bun strata list to see every command.',
			);
		}));

	test('an unknown option, a missing argument and a missing value print the usage line', () =>
		withApp(application, async (run, output) => {
			const usage =
				'\nUsage: bun strata make:model <Name> [options]\nRun bun strata help make:model for details.';

			for (const verbose of [[], ['--verbose']]) {
				expect(await run('make:model', '--feilds=x', ...verbose)).toBe(1);
				expect(output.errors.at(-1)).toBe(
					`Unknown option for make:model: --feilds. Did you mean --fields?${usage}`,
				);
			}

			expect(await run('make:model')).toBe(1);
			expect(output.errors.at(-1)).toBe(`make:model requires <Name>.${usage}`);
			expect(await run('make:model', 'Item', '--fields')).toBe(1);
			expect(output.errors.at(-1)).toBe(`Missing value for make:model option --fields.${usage}`);
			expect(await run('outbox:replay')).toBe(1);
			expect(output.errors.at(-1)).toContain('outbox:replay requires <event-id> and <listener>.');
		}));

	test('suggestions stay close to what was typed', () => {
		expect(closest('--feilds', ['--fields', '--factory'])).toEqual(['--fields']);
		expect(closest('migrat', ['migrate', 'make:test'])).toEqual(['migrate']);
		expect(closest('zz', ['up'])).toEqual([]);
		expect(closest('abc', [])).toEqual([]);
	});
});

test('a command the directory cannot run says so, and is still described', async () => {
	const root = await mkdtemp(join(tmpdir(), 'strata-outside-application-'));

	const output = captureConsole();

	const run = (...argv: string[]) => runCli({ cwd: root, argv, exitProcess: false });

	try {
		for (const argv of [
			['test', '--help'],
			['queue:work', '-h'],
			['help', 'schedule:run'],
		]) {
			output.logs.length = 0;
			expect(await run(...argv)).toBe(0);
			expect(output.logs[0]).toContain('Usage:');
		}

		for (const command of ['test', 'queue:work', 'schedule:run']) {
			expect(await run(command)).toBe(1);
			expect(output.errors.at(-1)).toBe(
				`bun strata ${command} runs inside an application: there is no src/app.ts here.`,
			);
		}

		await writeFakeApplication(root);
		expect(await run('queue:work')).toBe(1);
		expect(output.errors.at(-1)).toEndWith(
			'not available here: the application does not use redisQueue.',
		);
		expect(await run('tset')).toBe(1);
		expect(output.errors.at(-1)).toStartWith('Unknown command: tset.');
	} finally {
		output.restore();
		await rm(root, { force: true, recursive: true });
	}
});
