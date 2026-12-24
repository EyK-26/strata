import { expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { ApplicationCommand } from '@getstrata/bootstrap/contracts';
import { loadAppCommands, resolveApp, runCli } from '@getstrata/cli';

import {
	discoverCommands,
	parseApplicationCommand,
	validateProjectCommand,
} from '../../../packages/strata-cli/src/projectCommands.ts';
import { renderCliRegisterTs } from '../../../packages/strata-starter/src/renderCli.ts';

import { captureConsole, repoRoot } from './helpers.ts';

async function withinApp(run: (root: string) => Promise<void>): Promise<void> {
	const root = await mkdtemp(join(tmpdir(), 'strata-command-project-'));

	try {
		await mkdir(join(root, 'src/cli/commands'), { recursive: true });
		await symlink(join(repoRoot, 'node_modules'), join(root, 'node_modules'), 'dir');
		await writeFile(join(root, 'strata.config.ts'), 'export default { application: "./app.ts" };');
		await writeFile(join(root, 'src/cli/register.ts'), renderCliRegisterTs());
		await run(root);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
}

function invoke(root: string, ...argv: string[]): Promise<number> {
	return runCli({ cwd: root, argv, exitProcess: false });
}

test('discovered commands show usage, parse arguments and run with one owned command boot', () =>
	withinApp(async (root) => {
		const marker = join(root, 'run');

		await writeFile(
			join(root, 'app.ts'),
			`
import { appendFileSync } from 'node:fs';

const note = (message) => appendFileSync(${JSON.stringify(marker)}, message + '\\n');

export async function createApp(options) {
  note(JSON.stringify(options));
  return { context: { async dispose() { note('disposed'); } }, queue: 'the app queue' };
}
`,
		);
		await writeFile(
			join(root, 'src/cli/commands/Report.ts'),
			`
export default {
  name: "report:daily",
  description: "Print a daily report",
  arguments: [
    { name: "date", description: "Day to summarize" },
    { name: "workspace", description: "Workspace id", optional: true },
  ],
  options: {
    format: { type: "string", description: "Output format" },
    quiet: { type: "boolean", description: "Say less" },
  },
  run({ app, args, options }) {
    console.log(JSON.stringify({ args, options, queue: app.queue }));
    if (args.date === "fail") {
      throw new Error("Report failed.");
    }
  },
};
`,
		);

		const console = captureConsole();

		try {
			expect(await invoke(root, 'help')).toBe(0);
			expect(console.logs.at(-1)).toMatch(/report:daily +Print a daily report/);
			expect(await invoke(root, 'report:daily', '--help')).toBe(0);
			expect(console.logs.at(-1)).toContain('report:daily <date> [workspace] [options]');
			expect(console.logs.at(-1)).toContain('Day to summarize');
			expect(console.logs.at(-1)).toContain('Output format');
			expect(await invoke(root, 'report:daily')).toBe(1);
			expect(console.errors.at(-1)).toContain('requires <date>');
			expect(await invoke(root, 'report:daily', 'today', '--unknown')).toBe(1);
			expect(console.errors.at(-1)).toContain('--unknown');
			expect(await Bun.file(marker).exists()).toBe(false);

			expect(
				await invoke(root, 'report:daily', '--format=json', '--quiet', '--', 'today', '-workspace'),
			).toBe(0);
			expect(JSON.parse(console.logs.at(-1) ?? '')).toEqual({
				args: { date: 'today', workspace: '-workspace' },
				options: { format: 'json', quiet: true },
				queue: 'the app queue',
			});
			expect(await invoke(root, 'report:daily', 'fail')).toBe(1);
			expect(console.errors.at(-1)).toBe('Report failed.');
			expect(await Bun.file(marker).text()).toBe(
				'{"migrate":false,"mode":"command"}\ndisposed\n'.repeat(2),
			);
		} finally {
			console.restore();
		}
	}));

test('built-ins are reserved even when disabled', () =>
	withinApp(async (root) => {
		const source = (name: string) =>
			`export default { name: "${name}", description: "Example", run() {} };`;

		const output = captureConsole();

		try {
			await writeFile(
				join(root, 'strata.config.ts'),
				'export default { capabilities: { views: false } };',
			);
			await writeFile(join(root, 'src/cli/commands/A.ts'), source('make:view'));
			expect(await invoke(root, 'help')).toBe(0);
			expect(output.logs.at(-1)).toContain('make:model');
			expect(output.errors.at(-2)).toContain('Showing built-ins only');
			expect(output.errors.at(-1)).toContain('make:view');
			expect(output.errors.at(-1)).toContain('A.ts');
			expect(output.errors.at(-1)).toContain('Rename');
		} finally {
			output.restore();
		}
	}));

test('duplicate discovered commands identify both files in lexical order', () =>
	withinApp(async (root) => {
		const source = (name: string) =>
			`export default { name: "${name}", description: "Example", run() {} };`;

		const output = captureConsole();

		try {
			await writeFile(join(root, 'src/cli/commands/C.ts'), source('project:report'));
			await writeFile(join(root, 'src/cli/commands/B.ts'), source('project:report'));
			expect(await invoke(root, 'help')).toBe(0);
			expect(output.logs.at(-1)).toContain('migrate');
			expect(output.errors.at(-2)).toContain('Showing built-ins only');
			expect(output.errors.at(-1)).toBe(
				'Duplicate application command "project:report" in B.ts and C.ts. Choose a unique command name.',
			);
			expect(await invoke(root, 'project:report')).toBe(1);
			expect(output.errors.at(-1)).toContain('Duplicate application command');
			for (const builtin of ['migrate', 'start', 'make:command']) {
				expect(await invoke(root, builtin, '--help')).toBe(0);
			}
		} finally {
			output.restore();
		}
	}));

test('module commands contribute to help without booting and collisions name both modules', () =>
	withinApp(async (root) => {
		await mkdir(join(root, 'src/modules'));
		await writeFile(
			join(root, 'app.ts'),
			`
export async function loadAppModules() {
  const commands = { "module:report": { description: "Report on module data", run() {} } };

  return [{ name: "reports", commands }, { name: "inventory", commands: { ...commands } }];
}
export function createApp() { throw new Error("Unexpected application boot"); }
`,
		);

		const output = captureConsole();

		try {
			expect(await invoke(root, 'help')).toBe(0);
			expect(output.logs.at(-1)).toContain('migrate');
			expect(output.errors.at(-2)).toContain('Showing built-ins only');
			expect(output.errors.at(-1)).toContain('in module "reports" and module "inventory"');
		} finally {
			output.restore();
		}
	}));

test('module command help loads declarations without booting the application', () =>
	withinApp(async (root) => {
		await mkdir(join(root, 'src/modules'));
		await writeFile(
			join(root, 'app.ts'),
			`
export async function loadAppModules() {
  return [
    { name: "reports", commands: {
      "report:weekly": { description: "Report a whole week", run() {} },
      "report:daily": { description: "Report on module data", run() {} },
    } },
  ];
}
export function createApp() { throw new Error("Unexpected application boot"); }
`,
		);

		const output = captureConsole();

		try {
			expect(Object.keys(await loadAppCommands(await resolveApp(root)))).toEqual([
				'report:daily',
				'report:weekly',
			]);
			expect(await invoke(root, 'help')).toBe(0);
			expect(output.logs.at(-1)).toMatch(/report:daily +Report on module data/);
			expect(await invoke(root, 'report:daily', '--help')).toBe(0);
			expect(output.logs.at(-1)).toContain('Usage:\n  bun strata report:daily');
		} finally {
			output.restore();
		}
	}));

test('discovery ignores test and declaration files and reports filesystem failures', () =>
	withinApp(async (root) => {
		const directory = join(root, 'src/cli/commands');

		const failure = join(directory, 'Health.test.ts');

		await writeFile(failure, 'throw new Error("test modules must not be imported");');
		await writeFile(
			join(directory, 'Health.d.ts'),
			'declare const command: unknown; export default command;',
		);
		await writeFile(
			join(directory, 'Health.ts'),
			'export default { name: "project:health", description: "Check project status", run() {} };',
		);

		expect(await discoverCommands(join(root, 'missing'))).toEqual({});
		expect(Object.keys(await discoverCommands(directory))).toEqual(['project:health']);
		await expect(discoverCommands(failure)).rejects.toMatchObject({ code: 'ENOTDIR' });

		await writeFile(join(directory, 'Broken.ts'), 'export const command = {};');
		await expect(discoverCommands(directory)).rejects.toThrow(
			`Expected a default command export with a name, description and handler in ${join(directory, 'Broken.ts')}.`,
		);
	}));

test.each([
	['name', 'name: "Project:Health"', 'Invalid command "Project:Health".'],
	[
		'argument ordering',
		'arguments: [{name:"optional", description:"a", optional:true}, {name:"required", description:"b"}]',
		'Invalid command "project:health". Invalid argument "required".',
	],
	[
		'argument uniqueness',
		'arguments: [{name:"target", description:"a"}, {name:"target", description:"b"}]',
		'Invalid command "project:health". Invalid argument "target".',
	],
	[
		'reserved option',
		'options: {verbose: {type:"boolean", description:"a"}}',
		'Invalid command "project:health". Invalid option --verbose.',
	],
	[
		'undescribed command',
		'description: ""',
		'Invalid command "project:health". The description is missing.',
	],
	[
		'multi-line description',
		'description: "One.\\nTwo."',
		'Invalid command "project:health". The description is one line.',
	],
	[
		'undescribed argument',
		'arguments: [{name:"target"}]',
		'Invalid command "project:health". Describe the argument target.',
	],
	[
		'undescribed option',
		'options: {all: {type:"boolean"}}',
		'Invalid command "project:health". Describe the option --all.',
	],
	[
		'short form',
		'options: {all: {type:"boolean", description:"a", short:"h"}}',
		'The short form of --all must be a single letter no other option uses.',
	],
	[
		'example',
		'examples: [""]',
		'Invalid command "project:health". Examples are nonempty command lines.',
	],
])(
	'invalid project command %s prevents help from using the declaration',
	(_label, fields, message) =>
		withinApp(async (root) => {
			await writeFile(
				join(root, 'src/cli/commands/Health.ts'),
				`export default { name: "project:health", description: "Check status", run() {}, ${fields} };`,
			);

			const output = captureConsole();

			try {
				expect(await invoke(root, 'help')).toBe(0);
				expect(output.logs.at(-1)).toContain('make:model');
				expect(output.errors.at(-2)).toContain('Showing built-ins only');
				expect(output.errors.at(-1)).toContain(message);
				expect(output.logs.at(-1)).not.toContain('project:health');
			} finally {
				output.restore();
			}
		}),
);

test.each([
	['', {}, 'Application commands require an application entry in strata.config.ts.'],
	['app.ts', { application: './app.ts' }, 'must export createApp to run application commands.'],
])('custom usage and arity do not trigger application boot (%s)', (entry, config, message) =>
	withinApp(async (root) => {
		await writeFile(join(root, 'strata.config.ts'), `export default ${JSON.stringify(config)};`);
		await writeFile(join(root, 'app.ts'), 'export const createApp = false;');
		await writeFile(
			join(root, 'src/cli/commands/Health.ts'),
			`export default {
	name: "project:health", description: "Check status",
	arguments: [{name:"host", description: "The host"}],
	run() { throw new Error("must not dispatch without a booted app"); },
};`,
		);

		const output = captureConsole();

		try {
			expect(await invoke(root, 'project:health', '--help')).toBe(0);
			expect(output.logs.at(-1)).toContain('bun strata project:health <host>\n');
			expect(await invoke(root, 'project:health', 'a', 'b')).toBe(1);
			expect(output.errors.at(-1)).toStartWith('project:health received too many arguments.\n');
			expect(await invoke(root, 'project:health', 'a')).toBe(1);
			expect(output.errors.at(-1)).toContain(message);
			expect(entry === '' || output.errors.at(-1)?.includes(join(root, entry))).toBe(true);
		} finally {
			output.restore();
		}
	}),
);

const invalidModuleDeclarations: [source: string, message: string][] = [
	['export const loadAppModules = "invalid";', 'must export loadAppModules as a function.'],
	['export const loadAppModules = () => ({ reports: {} });', 'Expected a module array'],
	['export const loadAppModules = () => [{ commands: {} }];', 'Expected a named module'],
	[
		'export const loadAppModules = () => [{ name: "reports", commands: [] }];',
		'Expected a command map in module "reports".',
	],
	...[
		'null',
		'{ description: "Report", run() {}, arguments: [{ name: "date", optional: "yes" }] }',
		'{ description: "Report", run() {}, options: [] }',
		'{ description: "Report", run() {}, options: { limit: { type: "number" } } }',
	].map((command): [string, string] => [
		`export const loadAppModules = () => [{ name: "reports", commands: { "report:daily": ${command} } }];`,
		'Invalid command "report:daily" in module "reports".',
	]),
];

test.each(invalidModuleDeclarations)(
	'help validates untyped module declarations %#',
	(source, message) =>
		withinApp(async (root) => {
			await mkdir(join(root, 'src/modules'));
			await writeFile(join(root, 'app.ts'), source);

			const output = captureConsole();

			try {
				expect(await invoke(root, 'help')).toBe(0);
				expect(output.logs.at(-1)).toContain('make:model');
				expect(output.errors.at(-2)).toContain('Showing built-ins only');
				expect(output.errors.at(-1)).toContain(message);
				expect(output.logs.at(-1)).not.toContain('report:daily');
			} finally {
				output.restore();
			}
		}),
);

test.each([
	[
		'retains registered commands when there is no module loader',
		'export function createApp() { throw new Error("help must not boot the application"); }',
		false,
	],
	[
		'attributes a duplicate to the configured registry and module',
		`export const loadAppModules = () => [
			{ name: "billing" },
			{ name: "reports", commands: { "report:daily": { description: "Report status", run() {} } } },
		];`,
		true,
	],
] as const)('module discovery %s', (_label, source, duplicate) =>
	withinApp(async (root) => {
		await mkdir(join(root, 'src/modules'));
		await writeFile(
			join(root, 'src/cli/register.ts'),
			'export const commands = { "report:daily": { description: "Report status", run() {} } };',
		);
		await writeFile(join(root, 'app.ts'), source);

		const output = captureConsole();

		try {
			expect(await invoke(root, 'help')).toBe(0);

			if (!duplicate) {
				expect(output.logs.at(-1)).toMatch(/report:daily +Report status/);
			} else {
				expect(output.errors.at(-1)).toBe(
					'Duplicate application command "report:daily" in src/cli/register.ts and module "reports". Choose unique command names.',
				);
			}
		} finally {
			output.restore();
		}
	}),
);

test('async registration supplies the project command declarations used by help', () =>
	withinApp(async (root) => {
		await writeFile(
			join(root, 'src/cli/register.ts'),
			`export const commands = { "obsolete:report": { description: "Obsolete", run() {} } };
export async function registerCommands() {
	return { "report:daily": { description: "Report status", run() {} } };
}`,
		);

		const output = captureConsole();

		try {
			expect(await invoke(root, 'help')).toBe(0);
			expect(output.logs.at(-1)).toMatch(/report:daily +Report status/);
			expect(output.logs.at(-1)).not.toContain('obsolete:report');
		} finally {
			output.restore();
		}
	}));

function invokeCli(root: string, ...args: string[]) {
	return Bun.spawnSync([process.execPath, join(repoRoot, 'packages/strata-cli/cli.ts'), ...args], {
		cwd: root,
	});
}

test.each([
	['QueueWork', 'queue/work', 'Queue/WorkCommand.ts'],
	['secrets/check', 'SecretsCheck', 'SecretsCheckCommand.ts'],
])('make:command protects the normalized name of %s before writing %s', (first, second, path) =>
	withinApp(async (root) => {
		expect(invokeCli(root, 'make:command', first).exitCode).toBe(0);
		const duplicate = invokeCli(root, 'make:command', second);

		expect(duplicate.exitCode).toBe(1);
		expect(duplicate.stderr.toString()).toContain('already exists');
		expect(await Bun.file(join(root, 'src/cli/commands', path)).exists()).toBe(false);
		expect(invokeCli(root, 'help').exitCode).toBe(0);
	}),
);

test('a module command reserves its normalized scaffold name', () =>
	withinApp(async (root) => {
		await mkdir(join(root, 'src/modules'));
		await writeFile(
			join(root, 'app.ts'),
			`export const loadAppModules = () => [{name:'reports',commands:{'print-report':{description:'Report',run(){}}}}];`,
		);
		const duplicate = invokeCli(root, 'make:command', 'PrintReport');

		expect(duplicate.exitCode).toBe(1);
		expect(duplicate.stderr.toString()).toContain('already exists');
		expect(await Bun.file(join(root, 'src/cli/commands/PrintReportCommand.ts')).exists()).toBe(
			false,
		);
	}));

test('an unloadable command registry cannot take down built-ins or authorize a new name', () =>
	withinApp(async (root) => {
		await writeFile(
			join(root, 'strata.config.ts'),
			'export default {application:"./app.ts",server:"./server.ts"};',
		);
		await writeFile(join(root, 'src/cli/register.ts'), "throw new Error('registry unavailable');");
		await writeFile(
			join(root, 'app.ts'),
			`export const migrations={migrate(){console.log('ran migration');return 0;},status(){},rollback(){},fresh(){}};`,
		);
		await writeFile(join(root, 'server.ts'), "console.log('started server');");
		const help = invokeCli(root, 'help');

		expect(help.exitCode).toBe(0);
		expect(help.stderr.toString()).toContain('registry unavailable');
		const migrate = invokeCli(root, 'migrate');

		expect(migrate.exitCode).toBe(0);
		expect(migrate.stdout.toString()).toContain('ran migration');
		const start = invokeCli(root, 'start');

		expect(start.exitCode).toBe(0);
		expect(start.stdout.toString()).toContain('started server');
		const make = invokeCli(root, 'make:command', 'Example');

		expect(make.exitCode).toBe(1);
		expect(make.stderr.toString()).toContain('registry unavailable');
		expect(await Bun.file(join(root, 'src/cli/commands/ExampleCommand.ts')).exists()).toBe(false);
	}));

test.each([
	[['-l=5'], '5'],
	[['-l', '5'], '5'],
	[['--limit=5'], '5'],
	[['-l=-5'], '-5'],
	[['--', '-l=5'], undefined],
])('an application command reads %p as built-in commands do', (args, limit) => {
	const command: ApplicationCommand = {
		description: 'Sync.',
		arguments: [{ name: 'rest', description: 'Anything.', optional: true }],
		options: { limit: { type: 'string', short: 'l', description: 'How many.' } },
		run() {},
	};

	expect(parseApplicationCommand(command, args).options).toEqual(
		limit === undefined ? {} : { limit },
	);
});

test.each([
	[
		'run() {}',
		'Command "sync" in module "reports" has no description. Add a one-line description.',
	],
	['description: "Sync."', 'Invalid command "sync" in module "reports".'],
])('a module command { %s } is refused with what it lacks', (fields, message) =>
	withinApp(async (root) => {
		await mkdir(join(root, 'modules'));
		await writeFile(
			join(root, 'app.ts'),
			`export const loadAppModules = async () => [{ name: 'reports', commands: { sync: { ${fields} } } }];`,
		);

		await expect(
			loadAppCommands({
				root,
				application: join(root, 'app.ts'),
				modulesDirectory: join(root, 'modules'),
			}),
		).rejects.toThrow(message);
	}),
);

test('a command file without a description is told so', () =>
	withinApp(async (root) => {
		const directory = join(root, 'src/cli/commands');

		await writeFile(join(directory, 'Sync.ts'), 'export default { name: "sync", run() {} };');

		await expect(discoverCommands(directory)).rejects.toThrow(
			`The command "sync" in ${join(directory, 'Sync.ts')} has no description. Add a one-line description.`,
		);
	}));

test('a command without a run handler is refused', () => {
	expect(() => validateProjectCommand('sync', { description: 'Sync.' } as never)).toThrow(
		'Invalid command "sync". Supply run.',
	);
});

test('an application command can declare a required option, which the command line enforces', () =>
	withinApp(async (root) => {
		const command: ApplicationCommand = {
			description: 'Sync.',
			options: { since: { type: 'string', description: 'From when.', required: true } },
			run() {},
		};

		await writeFile(
			join(root, 'src/cli/commands/Sync.ts'),
			`export default { name: "sync", ...${JSON.stringify(command)}, run() {} };`,
		);
		const output = captureConsole();

		try {
			expect(await invoke(root, 'sync')).toBe(1);
			expect(output.errors.at(-1)).toContain('sync requires --since <value>.');
		} finally {
			output.restore();
		}
	}));
