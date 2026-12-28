import { expect, test } from 'bun:test';
import { join } from 'node:path';

for (const workspaces of [false, true]) {
	test(`generated admin claim lifecycle ${workspaces ? 'with' : 'without'} workspaces preserves rollback and production protections`, async () => {
		const child = Bun.spawn(
			[
				process.execPath,
				'scripts/verify-starter-admin-reset.ts',
				...(workspaces ? ['--workspaces'] : []),
			],
			{
				cwd: join(import.meta.dir, '../../..'),
				env: process.env,
				stdout: 'inherit',
				stderr: 'inherit',
				timeout: 110_000,
				killSignal: 'SIGTERM',
			},
		);

		expect(await child.exited).toBe(0);
	});
}
