import { expect, test } from 'bun:test';
import { join } from 'node:path';

import { withProductionRedis } from '../helpers/productionRedis';

test("the installed application's Postgres role reserves maintenance while fresh/upgraded runtime operations work", async () => {
	await withProductionRedis(async (env) => {
		const child = Bun.spawn(
			[process.execPath, join(import.meta.dir, '../../scripts/verify-postgres-runtime-grants.ts')],
			{
				env,
				cwd: join(import.meta.dir, '../..'),
				stdout: 'pipe',
				stderr: 'pipe',
				timeout: 110_000,
			},
		);

		const [stdout, stderr, exit] = await Promise.all([
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
			child.exited,
		]);

		expect({ stdout, stderr, exit }).toMatchObject({ exit: 0 });
		expect(stdout).toContain('"postgresRuntimeGrants":true');
		expect(stdout).toContain('"repairedByCli":true');
	});
});
