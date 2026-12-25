import { expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { applicationCommands } from '../../../packages/strata-cli/src/applicationCommands';
import { runCli } from '../../../packages/strata-cli/src/runCli';
import { scaffoldCommands } from '../../../packages/strata-cli/src/scaffold';
import { compileStarterFeatures } from '../../../packages/strata-starter/src/featurePlan';
import { renderReadme } from '../../../packages/strata-starter/src/renderDocumentation';
import {
	commands as repositoryCommands,
	contracts as repositoryContracts,
} from '../../../src/cli/register';
import { fixtureLayers, parseFixtureArgs } from '../../helpers/starterFixture';

import { captureConsole, repoRoot } from './helpers';

test('HTTP test instructions join the generated database credentials for each tenancy choice', () => {
	for (const tenancy of ['none', 'rls']) {
		const plan = compileStarterFeatures(
			fixtureLayers(parseFixtureArgs(['--frontend=api', '--yes', `--tenancy=${tenancy}`])),
		);

		const readme = renderReadme('app', plan);

		// One command migrates the test database named in .env; RLS also needs the operations URL.
		expect(readme).toContain('bun run db:migrate:test');
		expect(readme).toContain(
			tenancy === 'rls'
				? '`bun test` reads `TEST_DATABASE_URL` and `TEST_OPERATIONS_DATABASE_URL` from `.env`'
				: '`bun test` reads `TEST_DATABASE_URL` from `.env`',
		);
	}
});

test('all shipped commands show help and reject unknown options before boot or dispatch', async () => {
	const root = await mkdtemp(join(tmpdir(), 'strata-command-options-'));

	const captured = captureConsole();

	const sentinel = 'throw new Error("must not import application, preload or command entry");';

	const driver = process.env.QUEUE_DRIVER;

	try {
		process.env.QUEUE_DRIVER = 'redis';
		await mkdir(join(root, 'src/db'), { recursive: true });
		await mkdir(join(root, 'resources/js'), { recursive: true });
		await writeFile(join(root, 'src/app.ts'), sentinel);
		await writeFile(join(root, 'src/db/seed.ts'), sentinel);
		await symlink(join(repoRoot, 'node_modules'), join(root, 'node_modules'), 'dir');

		for (const registry of [repositoryCommands, undefined]) {
			const contracts = registry ? repositoryContracts : undefined;

			const names = new Set([
				'help',
				'dev',
				'start',
				'run',
				'migrate',
				'migrate:fresh',
				'migrate:status',
				'migrate:rollback',
				'secrets:check',
				...Object.keys(scaffoldCommands),
				...Object.keys(applicationCommands({ root, application: 'sentinel.ts' })),
				...Object.keys(registry ?? { 'auth:provision-admin': true }),
			]);

			for (const command of names) {
				for (const flag of ['--help', '-h']) {
					const status = await runCli({
						cwd: root,
						exitProcess: false,
						commands: registry,
						allowBuiltinOverrides: true,
						contracts,
						argv: [command, flag],
					});

					expect(status, `${command} ${flag}`).toBe(0);
					expect(captured.logs.at(-1)).toContain(`bun strata ${command}`);
				}

				expect(
					await runCli({
						cwd: root,
						exitProcess: false,
						commands: registry,
						allowBuiltinOverrides: true,
						contracts,
						argv: [command, '--typo'],
					}),
					command,
				).toBe(1);
				expect(captured.errors.at(-1)).toContain(`Unknown option for ${command}: --typo.`);
			}

			for (const command of [
				'queue:flush-failed',
				'queue:flush-quarantined',
				'queue:recover-quarantined',
			]) {
				expect(
					await runCli({
						cwd: root,
						exitProcess: false,
						commands: registry,
						allowBuiltinOverrides: true,
						contracts,
						argv: [command],
					}),
				).toBe(1);
				expect(captured.errors.at(-1)).toContain('--force option to confirm deletion');
				expect(
					await runCli({
						cwd: root,
						exitProcess: false,
						commands: registry,
						allowBuiltinOverrides: true,
						contracts,
						argv: [command, '--force', '--help'],
					}),
				).toBe(0);
				expect(captured.logs.at(-1)).toContain(`bun strata ${command} --force`);
			}

			for (const command of ['queue:flush-failed', 'queue:flush-quarantined']) {
				for (const value of ['no', '', 'yes']) {
					expect(
						await runCli({
							cwd: root,
							exitProcess: false,
							commands: registry,
							allowBuiltinOverrides: true,
							contracts,
							argv: [command, `--force=${value}`],
						}),
					).toBe(1);
					expect(captured.errors.at(-1)).toContain(
						`${command} option --force does not take a value; pass --force on its own.`,
					);
				}
			}

			// What says that a command got past the guard: src/app.ts was loaded, or the repository
			// CLI, which has no application, refused in its own words.
			const reached = registry
				? /only manages framework test fixtures|must not import application/
				: /must not import application/;

			const previousAppEnv = process.env.APP_ENV;

			try {
				for (const command of ['migrate:rollback', ...(registry ? ['rollback'] : [])]) {
					const run = (...args: string[]) =>
						runCli({
							cwd: root,
							exitProcess: false,
							commands: registry,
							allowBuiltinOverrides: true,
							contracts,
							argv: [command, ...args],
						});

					for (const appEnv of ['production', 'staging', 'prod']) {
						process.env.APP_ENV = appEnv;
						expect(await run(), `${command} ${appEnv}`).toBe(1);
						expect(captured.errors.at(-1)).toBe(
							`${command} changes the database schema in the ${appEnv} environment; pass --force to confirm.`,
						);
						expect(await run('--force=yes')).toBe(1);
						expect(captured.errors.at(-1)).toContain('does not take a value');
						expect(await run('--force'), `${command} ${appEnv} --force`).toBe(1);
						expect(captured.errors.at(-1)).toMatch(reached);
						expect(await run('--force', '--help')).toBe(0);
						expect(captured.logs.at(-1)).toContain(`bun strata ${command} [options]`);
					}

					for (const appEnv of ['local', 'test', 'development']) {
						process.env.APP_ENV = appEnv;
						expect(await run(), `${command} ${appEnv}`).toBe(1);
						expect(captured.errors.at(-1)).toMatch(reached);
					}
				}
			} finally {
				if (previousAppEnv === undefined) {
					delete process.env.APP_ENV;
				} else {
					process.env.APP_ENV = previousAppEnv;
				}
			}

			expect(
				await runCli({
					cwd: root,
					exitProcess: false,
					commands: registry,
					allowBuiltinOverrides: true,
					contracts,
					argv: ['queue:failed', '1', 'extra'],
				}),
			).toBe(1);
			expect(captured.errors.at(-1)).toContain('queue:failed received too many arguments');
		}

		expect(
			await runCli({ cwd: root, exitProcess: false, argv: ['auth:provision-admin', '--email'] }),
		).toBe(1);
		expect(captured.errors.at(-1)).toContain(
			'Missing value for auth:provision-admin option --email',
		);
	} finally {
		if (driver === undefined) {
			delete process.env.QUEUE_DRIVER;
		} else {
			process.env.QUEUE_DRIVER = driver;
		}

		captured.restore();
		await rm(root, { force: true, recursive: true });
	}
});

test('--version prints the CLI package version without loading the application', async () => {
	const root = await mkdtemp(join(tmpdir(), 'strata-command-version-'));

	const captured = captureConsole();

	try {
		const { name, version } = await Bun.file(
			join(import.meta.dir, '../../../packages/strata-cli/package.json'),
		).json();

		for (const registry of [repositoryCommands, undefined]) {
			const contracts = registry ? repositoryContracts : undefined;

			expect(
				await runCli({
					cwd: root,
					exitProcess: false,
					commands: registry,
					allowBuiltinOverrides: true,
					contracts,
					argv: ['--version'],
				}),
			).toBe(0);
			expect(captured.logs.at(-1)).toBe(`${name} ${version}`);
		}

		expect(name).toBe('@getstrata/cli');
		expect(version).toMatch(/^\d+\.\d+\.\d+/);
	} finally {
		captured.restore();
		await rm(root, { force: true, recursive: true });
	}
});

test('recognized options and arguments owned by the command reach its handler', async () => {
	const root = await mkdtemp(join(tmpdir(), 'strata-command-valid-options-'));

	const calls: string[][] = [];

	const handler =
		async () =>
		(...args: string[]) => {
			calls.push(args);
		};

	const commands = {
		run: handler,
		rollback: handler,
		'make:model': handler,
		'outbox:replay': handler,
		'auth:provision-admin': handler,
		'custom:command': handler,
	};

	try {
		for (const argv of [
			['run', '--verbose', 'script.ts', '--help', '--verbose'],
			['rollback', '--force'],
			['make:model', 'Item', '-mfsc', '--table=custom_items'],
			['outbox:replay', '--', '--old-event', '-listener'],
			['auth:provision-admin', '--password-stdin', '--email=a@b.test', '--name', '-h'],
			['custom:command', '--custom-setting=value'],
		]) {
			expect(
				await runCli({
					cwd: root,
					commands,
					allowBuiltinOverrides: true,
					contracts: {
						rollback: {
							description: 'Roll back',
							options: { force: { type: 'boolean', description: 'Confirm' } },
						},
						'custom:command': {
							description: 'Take a setting',
							options: { 'custom-setting': { type: 'string', description: 'Any value' } },
						},
					},
					argv,
					exitProcess: false,
				}),
			).toBe(0);
		}

		expect(calls).toEqual([
			['script.ts', '--help', '--verbose'],
			['--force'],
			['Item', '-mfsc', '--table=custom_items'],
			['--old-event', '-listener'],
			['--password-stdin', '--email=a@b.test', '--name', '-h'],
			['--custom-setting=value'],
		]);
	} finally {
		await rm(root, { force: true, recursive: true });
	}
});

test('a caller contract can declare short flags and a pass-through script', async () => {
	const root = await mkdtemp(join(tmpdir(), 'strata-command-contract-fields-'));

	const calls: string[][] = [];

	const captured = captureConsole();

	const handler =
		async () =>
		(...args: string[]) => {
			calls.push(args);
		};

	const flag = (short: string) => ({ type: 'boolean' as const, short, description: short });

	const contracts = {
		'custom:build': {
			description: 'Build with short flags',
			options: { alpha: flag('a'), beta: flag('b') },
		},
		'custom:exec': {
			description: 'Run a script',
			arguments: [{ name: 'file', description: 'The script' }],
			passThrough: true,
		},
	};

	const commands = { 'custom:build': handler, 'custom:exec': handler };

	const invoke = (argv: string[]) =>
		runCli({
			cwd: root,
			commands,
			allowBuiltinOverrides: true,
			contracts,
			argv,
			exitProcess: false,
		});

	try {
		expect(await invoke(['custom:build', '-ab', '-b'])).toBe(0);
		expect(await invoke(['custom:exec', 'task.ts', '--flag', '--help'])).toBe(0);
		expect(calls).toEqual([
			['-ab', '-b'],
			['task.ts', '--flag', '--help'],
		]);

		for (const option of ['-abc', '-', '--a']) {
			expect(await invoke(['custom:build', option]), option).toBe(1);
			expect(captured.errors.at(-1)).toStartWith(`Unknown option for custom:build: ${option}.`);
		}

		expect(await invoke(['custom:exec', '--flag', 'task.ts'])).toBe(1);
		expect(captured.errors.at(-1)).toStartWith('Unknown option for custom:exec: --flag.');
	} finally {
		captured.restore();
		await rm(root, { force: true, recursive: true });
	}
});
