import { expect, test } from 'bun:test';
import { join } from 'node:path';

test('generated OIDC with workspaces: installed packages complete a real HTTP handshake', async () => {
	const child = Bun.spawn(
		[process.execPath, join(import.meta.dir, '../../../scripts/verify-generated-oidc.ts')],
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
