import { afterAll, describe, expect, mock, spyOn, test } from 'bun:test';
import { existsSync } from 'node:fs';

import type { Mailer } from '@getstrata/core/mail/mailer';
import type { StorageManager } from '@getstrata/core/storage/storage';

import { useRepositoryAppFeatures } from '../../helpers/repositoryAppFeatures';
import { restoreEnvVar } from '../../helpers/restoreEnv';
import { cliTestEnv, formatCliResult, mockProcessExit, repoRoot } from '../../unit/cli/helpers';

useRepositoryAppFeatures();

const contexts: Array<{ stop(): Promise<void> }> = [];

afterAll(async () => {
	await Promise.all(contexts.map((context) => context.stop()));
	mock.restore();
});

describe('createTinkerContext', () => {
	test('exposes container and facades', async () => {
		mock.restore();
		const { createTinkerContext: createContext } = await import('../../../src/cli/commands/tinker');

		const context = await createContext();

		contexts.push(context);

		expect(context.container).toBeDefined();
		expect(context.dependencies.container).toBe(context.container);
		expect(typeof context.mailer).toBe('function');
		expect(typeof context.storage).toBe('function');
	});

	test('mailer and storage facades return the scoped mailer and the container storage', async () => {
		mock.restore();
		const { createTinkerContext: createContext } = await import('../../../src/cli/commands/tinker');

		const { Mailer: MailerClass } = await import('@getstrata/core/mail/mailer');

		const context = await createContext();

		contexts.push(context);

		const mailer = context.mailer();

		expect(mailer).toBeInstanceOf(MailerClass);
		expect(context.mailer()).toBe(mailer);
		expect(context.storage()).toBe(context.dependencies.storage);
	});

	test('assignTinkerGlobals exposes globals for the REPL preload', async () => {
		mock.restore();
		const { assignTinkerGlobals: assignGlobals, createTinkerContext: createContext } =
			await import('../../../src/cli/commands/tinker');

		const context = await createContext();

		contexts.push(context);
		assignGlobals(context);

		expect((globalThis as { container?: unknown }).container).toBe(context.container);
		expect(typeof (globalThis as { mailer?: () => Mailer }).mailer).toBe('function');
		expect(typeof (globalThis as { storage?: () => StorageManager }).storage).toBe('function');
	});
});

describe('tinker preload script', () => {
	test('runs a one-liner against the tinker context', async () => {
		const script = `
      import { createTinkerContext } from "./src/cli/commands/tinker.ts";
      const ctx = await createTinkerContext();
      console.log(JSON.stringify({
        hasContainer: Boolean(ctx.container),
        mailerName: ctx.mailer().constructor.name,
      }));
      await ctx.stop();
    `;

		const previousMailDriver = process.env.MAIL_DRIVER;

		const previousMailHost = process.env.MAIL_HOST;

		process.env.MAIL_DRIVER = 'smtp';
		delete process.env.MAIL_HOST;

		const proc = Bun.spawn(['bun', '-e', script], {
			cwd: repoRoot,
			stdout: 'pipe',
			stderr: 'pipe',
			env: cliTestEnv(),
		});

		try {
			const [stdout, stderr, exitCode] = await Promise.all([
				new Response(proc.stdout).text(),
				new Response(proc.stderr).text(),
				proc.exited,
			]);

			if (exitCode !== 0 || stderr !== '') {
				throw new Error(
					`tinker one-liner failed.\n${formatCliResult({ stdout, stderr, exitCode })}`,
				);
			}

			expect(JSON.parse(stdout)).toMatchObject({ hasContainer: true });
		} finally {
			restoreEnvVar('MAIL_DRIVER', previousMailDriver);
			restoreEnvVar('MAIL_HOST', previousMailHost);
		}
	});
});

describe('tinkerCommand', () => {
	async function withEnv(
		values: Record<string, string | undefined>,
		run: () => Promise<void>,
	): Promise<void> {
		const previous = Object.fromEntries(
			Object.keys(values).map((key) => [key, process.env[key]] as const),
		);

		for (const [key, value] of Object.entries(values)) {
			restoreEnvVar(key, value);
		}

		try {
			await run();
		} finally {
			for (const [key, value] of Object.entries(previous)) {
				restoreEnvVar(key, value);
			}
		}
	}

	// The REPL child process is the external boundary; replace it with a fake that exits.
	function fakeRepl(exitCode: number) {
		return spyOn(Bun, 'spawn').mockImplementation((() => ({
			exited: Promise.resolve(exitCode),
		})) as unknown as typeof Bun.spawn);
	}

	test('refuses to start in production without the break-glass flag', async () => {
		const { tinkerCommand } = await import('../../../src/cli/commands/tinker');

		const spawn = fakeRepl(0);

		try {
			await withEnv({ APP_ENV: 'production', STRATA_TINKER_FORCE: undefined }, async () => {
				await expect(tinkerCommand()).rejects.toThrow('tinker is disabled in production');
			});
			expect(spawn).not.toHaveBeenCalled();
		} finally {
			spawn.mockRestore();
		}
	});

	test('starts a bun REPL with the tinker preload and inherited stdio', async () => {
		const { tinkerCommand } = await import('../../../src/cli/commands/tinker');

		const spawn = fakeRepl(0);

		try {
			await withEnv({ APP_ENV: 'production', STRATA_TINKER_FORCE: 'true' }, async () => {
				await tinkerCommand();
			});

			expect(spawn).toHaveBeenCalledTimes(1);
			const [command, options] = spawn.mock.calls[0] as unknown as [
				string[],
				{ cwd: string; env: Record<string, string>; stdin: string; stdout: string; stderr: string },
			];

			expect(command.slice(0, 3)).toEqual(['bun', 'repl', '--preload']);
			expect(command[3]?.endsWith('src/cli/commands/tinkerPreload.ts')).toBe(true);
			expect(existsSync(command[3] as string)).toBe(true);
			expect(options).toMatchObject({
				cwd: process.cwd(),
				stdin: 'inherit',
				stdout: 'inherit',
				stderr: 'inherit',
			});
			expect(options.env.STRATA_TINKER_FORCE).toBe('true');
		} finally {
			spawn.mockRestore();
		}
	});

	test('propagates a failing REPL exit code', async () => {
		const { tinkerCommand } = await import('../../../src/cli/commands/tinker');

		const spawn = fakeRepl(3);

		const exit = mockProcessExit();

		try {
			await expect(tinkerCommand()).rejects.toThrow('process.exit');
			expect(exit.getCode()).toBe(3);
		} finally {
			exit.restore();
			spawn.mockRestore();
		}
	});
});
