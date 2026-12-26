import { afterEach, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { resolveApp } from '#cli/resolveApp';
import { runCli } from '#cli/runCli';

import { writeFakeApplication } from './fakeApplication';

const tempDirectories: string[] = [];

afterEach(async () => {
	while (tempDirectories.length > 0) {
		const directory = tempDirectories.pop();

		if (directory) {
			await rm(directory, { recursive: true, force: true });
		}
	}
});

/** A composed application, reduced to the schema commands the CLI calls. */
const APPLICATION = `export const migrations = {
  async migrate() { console.log("migrated"); },
  async rollback() { return 0; },
  async status() { return []; },
  async fresh() { console.log("fresh"); },
};
export async function boot() { return { context: { async dispose() {} } }; }
`;

async function createTempApp(): Promise<string> {
	const workspace = await mkdtemp(join(tmpdir(), 'strata-cli-app-'));

	tempDirectories.push(workspace);
	await writeFile(join(workspace, 'application.ts'), APPLICATION);
	await writeFakeApplication(workspace, 'application.ts');
	await mkdir(join(workspace, 'src/db'), { recursive: true });
	await mkdir(join(workspace, 'src/scripts'), { recursive: true });
	await writeFile(
		join(workspace, 'src/db/seed.ts'),
		`export default async function seed() { console.log("seeded"); }
`,
	);
	await writeFile(join(workspace, 'src/scripts/echo.ts'), `console.log("script-ok");\n`);

	return workspace;
}

describe('published strata CLI', () => {
	test('does not import a product-app src/cli', async () => {
		const source = await readFile(
			join(import.meta.dir, '../../../packages/strata-framework/cli/cli.ts'),
			'utf8',
		);

		expect(source).not.toContain('src/cli/index');
		expect(source).not.toContain('../../src/cli');
	});

	test('resolveApp finds the application at or above the working directory', async () => {
		const workspace = await createTempApp();

		for (const from of [workspace, join(workspace, 'src/db')]) {
			const app = await resolveApp(from);

			expect(app.root).toBe(await realpath(workspace));
			expect(app.application).toBe(join(app.root, 'src/app.ts'));
			expect(app.server).toEndWith('packages/strata-framework/cli/serveEntry.ts');
			expect(app.seed).toBe(join(app.root, 'src/db/seed.ts'));
		}
	});

	test('help lists framework commands without a product app', async () => {
		const workspace = await createTempApp();

		const logs: string[] = [];

		const originalLog = console.log;

		console.log = (...args: unknown[]) => {
			logs.push(args.map(String).join(' '));
		};

		try {
			const code = await runCli({
				cwd: workspace,
				argv: ['help'],
				skipBoot: true,
				exitProcess: false,
			});

			expect(code).toBe(0);
		} finally {
			console.log = originalLog;
		}

		expect(logs.join('\n')).toContain('dev');
		expect(logs.join('\n')).toContain('migrate');
		expect(logs.join('\n')).toContain('  secrets:check ');
		expect(logs.join('\n')).not.toContain('openapi:validate');
	});

	test('migrate runs the migrations the application definition returns', async () => {
		const workspace = await createTempApp();

		const logs: string[] = [];

		const originalLog = console.log;

		console.log = (...args: unknown[]) => {
			logs.push(args.map(String).join(' '));
		};

		try {
			const code = await runCli({
				cwd: workspace,
				argv: ['migrate'],
				skipBoot: true,
				exitProcess: false,
			});

			expect(code).toBe(0);
		} finally {
			console.log = originalLog;
		}

		expect(logs).toContain('migrated');
		expect(logs).not.toContain('seeded');
		expect(logs.at(-1)).toBe('Migrations applied.');
	});

	test('rejects unknown commands', async () => {
		const workspace = await createTempApp();

		const errors: string[] = [];

		const originalError = console.error;

		const originalLog = console.log;

		console.error = (...args: unknown[]) => {
			errors.push(args.map(String).join(' '));
		};
		console.log = () => {};

		try {
			const code = await runCli({
				cwd: workspace,
				argv: ['not-a-real-command'],
				skipBoot: true,
				exitProcess: false,
			});

			expect(code).toBe(1);
		} finally {
			console.error = originalError;
			console.log = originalLog;
		}

		expect(errors.join('\n')).toContain('Unknown command: not-a-real-command');
	});

	for (const command of ['migrate', 'migrate:fresh']) {
		test(`${command} seeds only when explicitly requested`, async () => {
			const workspace = await createTempApp();

			const proc = Bun.spawn(
				[
					'bun',
					join(import.meta.dir, '../../../packages/strata-framework/cli/cli.ts'),
					command,
					'--seed',
				],
				{ cwd: workspace, stdout: 'pipe', stderr: 'pipe' },
			);

			const [stdout, stderr, exitCode] = await Promise.all([
				new Response(proc.stdout).text(),
				new Response(proc.stderr).text(),
				proc.exited,
			]);

			expect(stderr).toBe('');
			expect(exitCode).toBe(0);
			expect(stdout.split('\n').filter((line) => line === 'seeded')).toHaveLength(1);
		});
	}

	test.each(['production', 'staging', 'unknown-environment', ' StAgInG ', 'NODE_ENV production'])(
		'fresh rejects %s before importing reset code',
		async (environment) => {
			const workspace = await createTempApp();

			await writeFile(
				join(workspace, 'application.ts'),
				`console.log("must-not-import"); ${APPLICATION}`,
			);
			const proc = Bun.spawn(
				[
					'bun',
					join(import.meta.dir, '../../../packages/strata-framework/cli/cli.ts'),
					'migrate:fresh',
				],
				{
					cwd: workspace,
					env: {
						...process.env,
						APP_ENV: environment === 'NODE_ENV production' ? 'local' : environment,
						NODE_ENV: environment === 'NODE_ENV production' ? 'production' : 'development',
					},
					stdout: 'pipe',
					stderr: 'pipe',
				},
			);

			const [stdout, stderr, code] = await Promise.all([
				new Response(proc.stdout).text(),
				new Response(proc.stderr).text(),
				proc.exited,
			]);

			expect(code).not.toBe(0);
			expect(stdout).not.toContain('must-not-import');
			expect(stderr).toContain('development/test');
		},
	);

	test('fresh rejects unsupported flags before importing reset code', async () => {
		const workspace = await createTempApp();

		await writeFile(
			join(workspace, 'application.ts'),
			`console.log("must-not-import"); ${APPLICATION}`,
		);
		const proc = Bun.spawn(
			[
				'bun',
				join(import.meta.dir, '../../../packages/strata-framework/cli/cli.ts'),
				'migrate:fresh',
				'--force',
			],
			{
				cwd: workspace,
				stdout: 'pipe',
				stderr: 'pipe',
			},
		);

		const [stdout, stderr, code] = await Promise.all([
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
			proc.exited,
		]);

		expect(code).not.toBe(0);
		expect(stdout).not.toContain('must-not-import');
		expect(stderr).toContain('Unknown option for migrate:fresh: --force.');
	});

	test('fresh without --seed does not seed', async () => {
		const workspace = await createTempApp();

		const proc = Bun.spawn(
			[
				'bun',
				join(import.meta.dir, '../../../packages/strata-framework/cli/cli.ts'),
				'migrate:fresh',
			],
			{ cwd: workspace, stdout: 'pipe', stderr: 'pipe' },
		);

		const [stdout, exitCode] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);

		expect(exitCode).toBe(0);
		expect(stdout).not.toContain('seeded');
	});

	test('--seed with no seed export fails before applying migrations', async () => {
		const workspace = await createTempApp();

		await writeFile(join(workspace, 'src/db/seed.ts'), 'export const unrelated = 1;');
		const proc = Bun.spawn(
			[
				'bun',
				join(import.meta.dir, '../../../packages/strata-framework/cli/cli.ts'),
				'migrate',
				'--seed',
			],
			{ cwd: workspace, stdout: 'pipe', stderr: 'pipe' },
		);

		const [stdout, stderr, exitCode] = await Promise.all([
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
			proc.exited,
		]);

		expect(exitCode).not.toBe(0);
		expect(stdout).not.toContain('migrated');
		expect(stderr).toContain('Seeding needs src/db/seed.ts with a default export');
	});

	test.each([['--help'], ['-h'], ['help']])('%s prints the command list', async (flag) => {
		const workspace = await createTempApp();

		const logs: string[] = [];

		const errors: string[] = [];

		const originalError = console.error;

		const originalLog = console.log;

		console.log = (...args: unknown[]) => {
			logs.push(args.map(String).join(' '));
		};
		console.error = (...args: unknown[]) => {
			errors.push(args.map(String).join(' '));
		};

		try {
			const code = await runCli({
				cwd: workspace,
				argv: [flag],
				skipBoot: true,
				exitProcess: false,
			});

			expect(code).toBe(0);
		} finally {
			console.error = originalError;
			console.log = originalLog;
		}

		expect(logs.join('\n')).toContain('Available commands:');
		expect(errors.join('\n')).not.toContain('Unknown command');
	});

	test('run executes a file in the application', async () => {
		const workspace = await createTempApp();

		const proc = Bun.spawn(
			[
				'bun',
				join(import.meta.dir, '../../../packages/strata-framework/cli/cli.ts'),
				'run',
				'src/scripts/echo.ts',
			],
			{
				cwd: workspace,
				stdout: 'pipe',
				stderr: 'pipe',
			},
		);

		const [stdout, exitCode] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);

		expect(exitCode).toBe(0);
		expect(stdout).toContain('script-ok');
	});
});
