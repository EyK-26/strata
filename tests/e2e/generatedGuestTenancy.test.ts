import { expect, test } from 'bun:test';
import { join } from 'node:path';

for (const tenancy of ['column', 'rls']) {
	test(`generated ${tenancy} header identities respect tenant policy without account tables`, async () => {
		const child = Bun.spawn(
			[process.execPath, 'scripts/verify-starter-guest-tenancy.ts', `--tenancy=${tenancy}`],
			{
				cwd: join(import.meta.dir, '../..'),
				stdout: 'inherit',
				stderr: 'inherit',
				timeout: 180000,
				killSignal: 'SIGTERM',
			},
		);

		expect(await child.exited).toBe(0);
	}, 190000);
}
