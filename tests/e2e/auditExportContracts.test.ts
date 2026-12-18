import { expect, test } from 'bun:test';
import { join } from 'node:path';

test('installed Postgres audit exporter releases only its own SQL scope before HTTP', async () => {
	const child = Bun.spawn(
		[
			process.execPath,
			join(import.meta.dir, '../../scripts/verify-repository-rebinding.ts'),
			'--audit-export-contracts',
		],
		{
			cwd: join(import.meta.dir, '../..'),
			env: process.env,
			stdout: 'pipe',
			stderr: 'pipe',
			timeout: 120000,
			killSignal: 'SIGTERM',
		},
	);

	const [stdout, stderr, exit] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);

	expect({ stdout, stderr, exit }).toMatchObject({ exit: 0 });
	expect(stdout).toContain('PASS installed repository binding: private state');
	expect(stdout).toContain('PASS installed audit exporter SQL scope');
}, 130000);
