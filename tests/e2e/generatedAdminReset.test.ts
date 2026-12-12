import { expect, test } from 'bun:test';
import { join } from 'node:path';

for (const tenancy of ['none', 'column', 'rls']) {
	test(`generated admin claim lifecycle ${tenancy} preserves rollback and production protections`, async () => {
		const child = Bun.spawn(
			[process.execPath, 'scripts/verify-starter-admin-reset.ts', `--tenancy=${tenancy}`],
			{
				cwd: join(import.meta.dir, '../..'),
				env: process.env,
				stdout: 'inherit',
				stderr: 'inherit',
				timeout: 180000,
				killSignal: 'SIGTERM',
			},
		);

		expect(await child.exited).toBe(0);
	}, 190000);
}
