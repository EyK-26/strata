import { expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { runCli } from '@getstrata/cli';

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
    { name: "workspace", optional: true },
  ],
  options: {
    format: { type: "string", description: "Output format" },
    quiet: { type: "boolean" },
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
			expect(console.logs.at(-1)).toContain('report:daily — Print a daily report');
			expect(await invoke(root, 'report:daily', '--help')).toBe(0);
			expect(console.logs.at(-1)).toContain(
				'report:daily <date> [workspace] [--format <value>] [--quiet]',
			);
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
			expect(await invoke(root, 'help')).toBe(1);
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
			expect(await invoke(root, 'help')).toBe(1);
			expect(output.errors.at(-1)).toBe(
				'Duplicate application command "project:report" in B.ts and C.ts. Choose a unique command name.',
			);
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
			expect(await invoke(root, 'help')).toBe(1);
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
    { name: "reports", commands: { "report:daily": { description: "Report on module data", run() {} } } },
  ];
}
export function createApp() { throw new Error("Unexpected application boot"); }
`,
		);

		const output = captureConsole();

		try {
			expect(await invoke(root, 'help')).toBe(0);
			expect(output.logs.at(-1)).toContain('report:daily — Report on module data');
			expect(await invoke(root, 'report:daily', '--help')).toBe(0);
			expect(output.logs.at(-1)).toContain('Usage: bun strata report:daily');
		} finally {
			output.restore();
		}
	}));
