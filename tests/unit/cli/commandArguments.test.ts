import { expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { applicationCommands } from '#cli/applicationCommands';
import { parseCommandArguments, validateCommandArguments } from '#cli/commandArguments';
import { runCli } from '#cli/runCli';

import { decide } from '../../../packages/create-strata/src/decisions.ts';
import { parseFlags } from '../../../packages/create-strata/src/flags.ts';
import { renderReadme } from '../../../packages/create-strata/src/renderDocumentation';
import { scaffoldCommands } from '../../helpers/scaffoldCommands';

import { captureConsole, replaceHandlers, repoRoot } from './helpers';

test('HTTP test instructions join the generated database credentials for each tenancy choice', () => {
	for (const tenancy of ['none', 'rls']) {
		const plan = decide(parseFlags(['--frontend=api', '--yes', `--tenancy=${tenancy}`]));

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
			'auth:provision-admin',
		]);

		for (const command of names) {
			for (const flag of ['--help', '-h']) {
				const status = await runCli([command, flag], { cwd: root });

				expect(status, `${command} ${flag}`).toBe(0);
				expect(captured.logs.at(-1)).toContain(`bun strata ${command}`);
			}

			expect(await runCli([command, '--typo'], { cwd: root }), command).toBe(1);
			expect(captured.errors.at(-1)).toContain(`Unknown option for ${command}: --typo.`);
		}

		for (const command of [
			'queue:flush-failed',
			'queue:flush-quarantined',
			'queue:recover-quarantined',
		]) {
			expect(await runCli([command], { cwd: root })).toBe(1);
			expect(captured.errors.at(-1)).toContain('--force option to confirm deletion');
			expect(await runCli([command, '--force', '--help'], { cwd: root })).toBe(0);
			expect(captured.logs.at(-1)).toContain(`bun strata ${command} --force`);
		}

		for (const command of ['queue:flush-failed', 'queue:flush-quarantined']) {
			for (const value of ['no', '', 'yes']) {
				expect(await runCli([command, `--force=${value}`], { cwd: root })).toBe(1);
				expect(captured.errors.at(-1)).toContain(
					`${command} option --force does not take a value; pass --force on its own.`,
				);
			}
		}

		// What says that a command got past the guard: src/app.ts was loaded.
		const reached = /must not import application/;

		const previousAppEnv = process.env.APP_ENV;

		const command = 'migrate:rollback';

		try {
			const run = (...args: string[]) => runCli([command, ...args], { cwd: root });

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
		} finally {
			if (previousAppEnv === undefined) {
				delete process.env.APP_ENV;
			} else {
				process.env.APP_ENV = previousAppEnv;
			}
		}

		expect(await runCli(['queue:failed', '1', 'extra'], { cwd: root })).toBe(1);
		expect(captured.errors.at(-1)).toContain('queue:failed received too many arguments');

		expect(await runCli(['auth:provision-admin', '--email'], { cwd: root })).toBe(1);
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

test('--version prints the framework package version without loading the application', async () => {
	const root = await mkdtemp(join(tmpdir(), 'strata-command-version-'));

	const captured = captureConsole();

	try {
		const { name, version } = await Bun.file(
			join(import.meta.dir, '../../../packages/strata-framework/package.json'),
		).json();

		expect(await runCli(['--version'], { cwd: root })).toBe(0);
		expect(captured.logs.at(-1)).toBe(`${name} ${version}`);

		expect(name).toBe('@getstrata/framework');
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

	const replaced = replaceHandlers({
		run: handler,
		'migrate:rollback': handler,
		'make:model': handler,
		'outbox:replay': handler,
		'auth:provision-admin': handler,
	});

	try {
		for (const argv of [
			['run', '--verbose', 'script.ts', '--help', '--verbose'],
			['migrate:rollback', '--force'],
			['make:model', 'Item', '-mfsc', '--table=custom_items'],
			['outbox:replay', '--', '--old-event', '-listener'],
			['auth:provision-admin', '--password-stdin', '--email=a@b.test', '--name', '-h'],
		]) {
			expect(await runCli(argv, { cwd: root }), argv.join(' ')).toBe(0);
		}

		expect(calls).toEqual([
			['script.ts', '--help', '--verbose'],
			['--force'],
			['Item', '-mfsc', '--table=custom_items'],
			['--old-event', '-listener'],
			['--password-stdin', '--email=a@b.test', '--name', '-h'],
		]);
	} finally {
		replaced.mockRestore();
		await rm(root, { force: true, recursive: true });
	}
});

test('a contract can declare short flags and a pass-through script', () => {
	const flag = (short: string) => ({ type: 'boolean' as const, short, description: short });

	const build = {
		description: 'Build with short flags',
		options: { alpha: flag('a'), beta: flag('b') },
	};

	const exec = {
		description: 'Run a script',
		arguments: [{ name: 'file', description: 'The script' }],
		passThrough: true,
	};

	const parse = (command: string, contract: typeof build | typeof exec, argv: string[]) => {
		const parsed = parseCommandArguments(argv, contract);

		validateCommandArguments(command, contract, parsed.args, parsed.literalArgs.length, {});

		return [...parsed.args, ...parsed.scriptArgs];
	};

	expect(parse('custom:build', build, ['-ab', '-b'])).toEqual(['-ab', '-b']);
	expect(parse('custom:exec', exec, ['task.ts', '--flag', '--help'])).toEqual([
		'task.ts',
		'--flag',
		'--help',
	]);

	for (const option of ['-abc', '-', '--a']) {
		expect(() => parse('custom:build', build, [option]), option).toThrow(
			`Unknown option for custom:build: ${option}.`,
		);
	}

	expect(() => parse('custom:exec', exec, ['--flag', 'task.ts'])).toThrow(
		'Unknown option for custom:exec: --flag.',
	);
});
