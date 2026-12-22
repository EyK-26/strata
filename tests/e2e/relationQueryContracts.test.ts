import { expect, test } from 'bun:test';
import { join } from 'node:path';

test('installed relation loaders retain SQL scopes and empty relation batches', async () => {
	const child = Bun.spawn(
		[
			process.execPath,
			join(import.meta.dir, '../../scripts/verify-model-sessions.ts'),
			'--relation-query-contracts',
		],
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
