import { expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { devCommand } from '../../../packages/strata-cli/src/commands/dev.ts';
import { runCommand } from '../../../packages/strata-cli/src/commands/run.ts';
import { startCommand } from '../../../packages/strata-cli/src/commands/start.ts';
import type { StrataAppConfig } from '../../../packages/strata-cli/src/types.ts';

test('run requires a path and forwards arguments and the child exit status', async () => {
	const root = process.cwd();

	await expect(runCommand({ root }, [])).rejects.toThrow('requires a file path');
	const previous = process.exitCode;

	try {
		for (const preload of [undefined, 'setup.ts']) {
			const app = { root, preload };

			const calls: string[][] = [];

			await runCommand(app, ['script.ts', '--force'], async (config, args) => {
				expect(config).toBe(app);
				calls.push(args);

				return 19;
			});
			expect(calls).toEqual([
				[...(preload ? ['--preload', preload] : []), join(root, 'script.ts'), '--force'],
			]);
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
			await expect(command({ root })).rejects.toThrow('No server entry');
			const application = join(root, 'createApp.ts');

			const marker = join(root, 'ready');

			await Bun.write(
				application,
				`export const migrations = { async migrate(){await Bun.write(${JSON.stringify(marker)},'ready');}, async rollback(){return 0;}, async status(){return [];}, async fresh(){} };`,
			);
			const calls: (readonly string[])[] = [];

			const launch = async (config: StrataAppConfig, args: readonly string[]) => {
				expect(config.root).toBe(root);
				expect(await Bun.file(marker).exists()).toBe(Boolean(config.preload));
				calls.push(args);

				return config.preload ? 23 : 0;
			};

			const app = { root, server: 'server.ts', application };

			await command(app, [], launch);
			expect(process.exitCode).toBe(previous);
			await command({ ...app, preload: 'setup.ts' }, ['--migrate'], launch);
			const args = [...(name === 'dev' ? ['--watch'] : []), app.server];

			// No --no-orphans: it would kill the server before its graceful shutdown runs.
			expect(calls).toEqual([args, ['--preload', 'setup.ts', ...args]]);
			expect(process.exitCode).toBe(23);
		} finally {
			process.exitCode = previous ?? 0;
			await rm(root, { recursive: true, force: true });
		}
	});
}
