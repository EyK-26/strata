/**
 * Pins what each CLI command shows and accepts: the command list per application file,
 * every command's --help, and which arguments reach the handler or are refused with which message.
 * It runs the command line with recording handlers in place of the commands' own, so nothing
 * boots. Regenerate the fixture with UPDATE_CLI_SURFACE=1 and review the diff.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { commandDefinition } from '#cli/commandDefinitions';
import { runCli } from '#cli/runCli';
import type { CommandInput } from '#cli/types';

import { captureConsole, replaceHandlers } from './helpers';

const fixturePath = join(import.meta.dir, '../../fixtures/cli-command-surface.json');

/** Argument lists that exercise every rule of the argument parser. */
const ARGUMENTS: readonly (readonly string[])[] = [
	[],
	['--typo'],
	['Name'],
	['one', 'two', 'three'],
	['--force'],
	['--force=yes'],
	['--seed'],
	['--migrate'],
	['Item', '-mfsc', '--table=items', '--resource'],
	['--email', 'admin@example.test', '--name', 'Admin', '--password-stdin', '--workspace'],
	['--', '-event', 'listener'],
	['script.ts', '--help', '--verbose'],
	['--web', '--rls', 'Billing'],
	['--frontend=api', '--database=pg', '--auth=jwt', '--no-mfa', 'app'],
];

/** Applications configured with no entry, only an application, and every entry. */
const configurations: Record<string, readonly string[]> = {
	bare: [],
	'application only': ['src/app.ts'],
	'every entry': ['src/app.ts', 'src/db/seed.ts'],
};

const roots: Record<string, string> = {};

let root = '';

beforeAll(async () => {
	for (const [label, entries] of Object.entries(configurations)) {
		const directory = await mkdtemp(join(tmpdir(), 'strata-command-surface-'));

		roots[label] = directory;
		await mkdir(join(directory, 'src/db'), { recursive: true });

		for (const entry of entries) {
			await writeFile(join(directory, entry), 'throw new Error("must not import entries");');
		}

		// What the CLI reads of an application with pages, without running it.
		if (entries.length > 0) {
			await mkdir(join(directory, 'resources/js'), { recursive: true });
		}
	}

	root = roots['every entry'] ?? '';
});

afterAll(async () => {
	await Promise.all(
		Object.values(roots).map((directory) => rm(directory, { recursive: true, force: true })),
	);
});

interface Outcome {
	status: number;
	logs: string[];
	errors: string[];
	calls: unknown[];
}

async function invoke(
	cwd: string,
	argv: readonly string[],
	calls: unknown[] = [],
): Promise<Outcome> {
	const captured = captureConsole();

	const before = calls.length;

	try {
		const status = await runCli(argv, { cwd });

		return { status, logs: captured.logs, errors: captured.errors, calls: calls.slice(before) };
	} finally {
		captured.restore();
	}
}

function names(listing: string): string[] {
	return [...listing.matchAll(/^ {2}([a-z][a-z0-9:-]*) {2,}/gm)].map(([, name]) => name ?? '');
}

async function surface() {
	const previous = process.env.APP_ENV;

	const driver = process.env.QUEUE_DRIVER;

	process.env.APP_ENV = 'local';
	process.env.QUEUE_DRIVER = 'redis';
	try {
		const listings: Record<string, string[]> = {};

		for (const [label, cwd] of Object.entries(roots)) {
			listings[label] = (await invoke(cwd, ['help'])).logs;
		}

		const commandNames = names(listings['every entry']?.join('\n') ?? '').sort();

		const commandsSurface: Record<string, Record<string, unknown>> = {};

		const calls: unknown[] = [];

		const general = await invoke(root, ['list'], calls);

		commandsSurface['(no arguments)'] = { help: general.logs };

		const replaced = replaceHandlers(
			Object.fromEntries(
				commandNames
					.filter((name) => commandDefinition(name)?.load)
					.map((name) => [
						name,
						(_app: unknown, { args, rest, options }: CommandInput) => {
							calls.push({ args, rest, options });
						},
					]),
			),
		);

		try {
			for (const name of commandNames) {
				const help = await invoke(root, [name, '--help'], calls);

				const outcomes: string[] = [];

				const cases =
					name === 'make:resource' ? [...ARGUMENTS, ['Shop/Product', '--crud']] : ARGUMENTS;

				for (const args of cases) {
					const outcome = await invoke(root, [name, ...args], calls);

					outcomes.push(
						`${JSON.stringify(args)} → ${outcome.status} ${
							outcome.status === 0
								? JSON.stringify(outcome.calls)
								: JSON.stringify(outcome.errors.join('\n'))
						}`,
					);
				}

				process.env.APP_ENV = 'production';
				const production = await invoke(root, [name], calls);

				process.env.APP_ENV = 'local';
				commandsSurface[name] = {
					help: help.status === 0 ? help.logs : help.errors,
					arguments: outcomes,
					production: `${production.status} ${production.errors.join('\n')}`,
				};
			}
		} finally {
			replaced.mockRestore();
		}

		const toplevel: Record<string, Outcome> = {};

		for (const argv of [
			['--help'],
			['-h'],
			['--verbose'],
			['--verbose', 'unknown:command'],
			['unknown:command'],
		]) {
			toplevel[argv.join(' ')] = await invoke(root, argv);
		}

		return { listings, commands: commandsSurface, toplevel };
	} finally {
		if (previous === undefined) {
			delete process.env.APP_ENV;
		} else {
			process.env.APP_ENV = previous;
		}

		if (driver === undefined) {
			delete process.env.QUEUE_DRIVER;
		} else {
			process.env.QUEUE_DRIVER = driver;
		}
	}
}

test('every command keeps its help text and argument contract', async () => {
	const actual = await surface();

	if (process.env.UPDATE_CLI_SURFACE === '1') {
		await Bun.write(fixturePath, `${JSON.stringify(actual, null, '\t')}\n`);
	}

	expect(actual).toEqual(await Bun.file(fixturePath).json());
});
