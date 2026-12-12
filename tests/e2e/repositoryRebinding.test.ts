import { expect, test } from 'bun:test';
import { join } from 'node:path';

test('installed private-state repository postgres: binding and native transactions', async () => {
	const child = Bun.spawn(
		[process.execPath, join(import.meta.dir, '../../scripts/verify-repository-rebinding.ts')],
		{
			cwd: join(import.meta.dir, '../..'),
			env: process.env,
			stdout: 'inherit',
			stderr: 'inherit',
			timeout: 120000,
			killSignal: 'SIGTERM',
		},
	);

	expect(await child.exited).toBe(0);
}, 130000);
