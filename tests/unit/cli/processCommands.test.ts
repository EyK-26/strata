import { expect, spyOn, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { run as runDev } from '#cli/commands/dev';
import { run as runScript } from '#cli/commands/run';
import { run as runStart } from '#cli/commands/start';
import * as loader from '#cli/loadApplication';
import { runCli } from '#cli/runCli';
import { SERVER_ENTRY } from '#cli/spawnBun';

import type { ComposedApplication } from '../../../src/bootstrap/application';
import { commandInput } from '../../helpers/commandLine';
import { writeFakeApplication } from '../../helpers/fakeApplication';

test('build writes the page scripts of an application, also of one without pages', async () => {
	const root = await mkdtemp(join(tmpdir(), 'strata-command-'));

	const log = spyOn(console, 'log').mockImplementation(() => {});

	try {
		await writeFakeApplication(root);
		expect(await runCli(['build'], { cwd: root })).toBe(0);
		expect(log).toHaveBeenCalledWith('Wrote 0 files to dist/pages.');
		expect(await Bun.file(join(root, 'dist/pages/manifest.json')).json()).toMatchObject({
			pages: {},
		});
	} finally {
		log.mockRestore();
		await rm(root, { recursive: true, force: true });
	}
});

test('run forwards arguments and the child exit status', async () => {
	const root = process.cwd();

	const app = { root };

	const calls: (readonly string[])[] = [];

	const previous = process.exitCode;

	try {
		await runScript(app, commandInput('run', ['script.ts', '--force']), async (config, args) => {
			expect(config).toBe(app);
			calls.push(args);

			return 19;
		});
		expect(calls).toEqual([[join(root, 'script.ts'), '--force']]);
		expect(process.exitCode).toBe(19);
	} finally {
		process.exitCode = previous ?? 0;
	}
});

for (const name of ['start', 'dev'] as const) {
	test(`${name} migrates before launch when asked and forwards exit status`, async () => {
		const root = await mkdtemp(join(tmpdir(), 'strata-command-'));

		const previous = process.exitCode;

		try {
			const migrated: string[] = [];

			const loaded = spyOn(loader, 'loadApplication').mockResolvedValue({
				migrations: {
					async migrate() {
						migrated.push('migrated');
					},
				},
			} as unknown as ComposedApplication);

			const calls: (readonly string[])[] = [];

			const launch = async (args: readonly string[]) => {
				// The migration runs before the launch that asked for it.
				expect(migrated).toHaveLength(calls.length);
				calls.push(args);

				return calls.length === 2 ? 23 : 0;
			};

			const app = { root, application: join(root, 'src/app.ts') };

			// `start` hands over the application, `dev` its root.
			const run = (options: string[]) =>
				name === 'start'
					? runStart(app, commandInput('start', options), async (config, args) => {
							expect(config.root).toBe(root);

							return await launch(args);
						})
					: runDev(app, commandInput('dev', options), async (directory, args) => {
							expect(directory).toBe(root);

							return await launch(args);
						});

			try {
				await run([]);
				expect(process.exitCode).toBe(previous);
				await run(['--migrate']);
			} finally {
				loaded.mockRestore();
			}

			// No --no-orphans: it would kill the server before its graceful shutdown runs.
			expect(SERVER_ENTRY).toEndWith('cli/serveEntry.ts');
			expect(calls).toEqual([[SERVER_ENTRY], [SERVER_ENTRY]]);
			expect(process.exitCode).toBe(23);
		} finally {
			process.exitCode = previous ?? 0;
			await rm(root, { recursive: true, force: true });
		}
	});
}

test('STRATA_WATCH=poll makes dev poll for changes, and no other value is taken', async () => {
	const polled: (boolean | undefined)[] = [];

	const previous = process.env.STRATA_WATCH;

	const run = () =>
		runDev(
			{ root: '/app' },
			commandInput('dev', ['--no-typecheck']),
			async (_root, _args, options) => {
				polled.push(options?.poll);

				return 0;
			},
		);

	try {
		delete process.env.STRATA_WATCH;
		await run();
		process.env.STRATA_WATCH = 'poll';
		await run();
		process.env.STRATA_WATCH = 'polling';
		await expect(run()).rejects.toThrow('STRATA_WATCH must be poll');
	} finally {
		if (previous === undefined) {
			delete process.env.STRATA_WATCH;
		} else {
			process.env.STRATA_WATCH = previous;
		}
	}

	expect(polled).toEqual([false, true]);
});
