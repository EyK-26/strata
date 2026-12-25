import { expect, spyOn, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { cliCommands } from '../../../packages/strata-cli/src/commandDefinitions.ts';
import { devCommand } from '../../../packages/strata-cli/src/commands/dev.ts';
import { runCommand } from '../../../packages/strata-cli/src/commands/run.ts';
import { startCommand } from '../../../packages/strata-cli/src/commands/start.ts';
import * as loader from '../../../packages/strata-cli/src/loadApplication';
import type { StrataAppConfig } from '../../../packages/strata-cli/src/types.ts';
import type { ComposedApplication } from '../../../src/bootstrap/application';

test('build writes the page scripts of the application it is run for', async () => {
	const root = await mkdtemp(join(tmpdir(), 'strata-command-'));

	const log = spyOn(console, 'log').mockImplementation(() => {});

	try {
		const command = await cliCommands({ root }).build?.();

		await command?.();
		expect(log).toHaveBeenCalledWith('Wrote 0 files to dist/pages.');
		expect(await Bun.file(join(root, 'dist/pages/manifest.json')).json()).toMatchObject({
			pages: {},
		});
	} finally {
		log.mockRestore();
		await rm(root, { recursive: true, force: true });
	}
});

test('run requires a path and forwards arguments and the child exit status', async () => {
	const root = process.cwd();

	await expect(runCommand({ root }, [])).rejects.toThrow('requires a file path');
	const previous = process.exitCode;

	try {
		{
			const app = { root };

			const calls: string[][] = [];

			await runCommand(app, ['script.ts', '--force'], async (config, args) => {
				expect(config).toBe(app);
				calls.push(args);

				return 19;
			});
			expect(calls).toEqual([[join(root, 'script.ts'), '--force']]);
			expect(process.exitCode).toBe(19);
		}
	} finally {
		process.exitCode = previous ?? 0;
	}
});

for (const [name, command] of [
	['start', startCommand],
	['dev', devCommand],
] as const) {
	test(`${name} validates options, migrates before launch and forwards exit status`, async () => {
		const root = await mkdtemp(join(tmpdir(), 'strata-command-'));

		const previous = process.exitCode;

		try {
			await expect(command({ root }, ['--unknown'])).rejects.toThrow(
				`${name} supports only --migrate`,
			);
			await expect(command({ root })).rejects.toThrow('No src/app.ts here');
			const migrated: string[] = [];

			const loaded = spyOn(loader, 'loadApplication').mockResolvedValue({
				migrations: {
					async migrate() {
						migrated.push('migrated');
					},
				},
			} as unknown as ComposedApplication);

			const calls: (readonly string[])[] = [];

			const launch = async (config: StrataAppConfig, args: readonly string[]) => {
				expect(config.root).toBe(root);
				// The migration runs before the launch that asked for it.
				expect(migrated).toHaveLength(calls.length);
				calls.push(args);

				return calls.length === 2 ? 23 : 0;
			};

			const app = { root, server: 'server.ts', application: join(root, 'src/app.ts') };

			try {
				await command(app, [], launch);
				expect(process.exitCode).toBe(previous);
				await command(app, ['--migrate'], launch);
			} finally {
				loaded.mockRestore();
			}

			// No --no-orphans: it would kill the server before its graceful shutdown runs.
			expect(calls).toEqual([[app.server], [app.server]]);
			expect(process.exitCode).toBe(23);
		} finally {
			process.exitCode = previous ?? 0;
			await rm(root, { recursive: true, force: true });
		}
	});
}
