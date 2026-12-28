import { expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { commandRegistry } from '#cli/commandDefinitions';
import { runCli } from '#cli/runCli';
import type { RunCommand } from '#cli/types';

import { decide } from '../../../packages/create-strata/src/decisions.ts';
import { parseFlags } from '../../../packages/create-strata/src/flags.ts';
import { renderReadme } from '../../../packages/create-strata/src/renderDocumentation';
import { scaffoldCommands } from '../../helpers/scaffoldCommands';

import { captureConsole, replaceHandlers, repoRoot } from './helpers';

test('HTTP test instructions join the generated database credentials with and without workspaces', () => {
	for (const workspaces of [false, true]) {
		const plan = decide(
			parseFlags(['--frontend=api', '--yes', ...(workspaces ? ['--workspaces'] : [])]),
		);

		const readme = renderReadme('app', plan);

		// One command migrates the test database named in .env; RLS also needs the operations URL.
		expect(readme).toContain('bun run db:migrate:test');
		expect(readme).toContain(
			workspaces
				? '`bun run test` gives each test 30 s and reads `TEST_DATABASE_URL` and `TEST_OPERATIONS_DATABASE_URL` from `.env`'
				: '`bun run test` gives each test 30 s and reads `TEST_DATABASE_URL` from `.env`',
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
			...Object.entries(commandRegistry({ root, application: 'sentinel.ts' }))
				.filter(([, definition]) => definition.load && !definition.forwardsRest)
				.map(([name]) => name),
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
			expect(captured.errors.at(-1)).toContain(`${command} requires --force.`);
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

test('recognized options and arguments reach the command by their names', async () => {
	const root = await mkdtemp(join(tmpdir(), 'strata-command-valid-options-'));

	const calls: unknown[] = [];

	const handler: RunCommand = (_app, { args, rest, options }) => {
		calls.push({ args, rest, options });
	};

	const replaced = replaceHandlers({
		run: handler,
		'migrate:rollback': handler,
		'make:model': handler,
		'outbox:retry': handler,
		'auth:provision-admin': handler,
	});

	try {
		for (const argv of [
			['run', '--verbose', 'script.ts', '--help', '--verbose'],
			['migrate:rollback', '--force'],
			['make:model', 'Item', '-mfs', '--table=custom_items'],
			['outbox:retry', '--', '--old-event', '-listener'],
			['auth:provision-admin', '--password-stdin', '--email=a@b.test', '--name=-h'],
		]) {
			expect(await runCli(argv, { cwd: root }), argv.join(' ')).toBe(0);
		}

		expect(calls).toEqual([
			{ args: { file: 'script.ts' }, rest: ['--help', '--verbose'], options: {} },
			{ args: {}, rest: [], options: { force: true } },
			{
				args: { Name: 'Item' },
				rest: [],
				options: { migration: true, factory: true, seeder: true, table: 'custom_items' },
			},
			{ args: { 'event-id': '--old-event', listener: '-listener' }, rest: [], options: {} },
			{
				args: {},
				rest: [],
				options: { 'password-stdin': true, email: 'a@b.test', name: '-h' },
			},
		]);
	} finally {
		replaced.mockRestore();
		await rm(root, { force: true, recursive: true });
	}
});
