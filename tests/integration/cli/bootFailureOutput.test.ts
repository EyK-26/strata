import { expect, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * A boot failure of a long-running command prints its message, without a stack, a source
 * frame or a shutdown label, and exits with status 1, as `queue:work` does.
 */

const cli = join(import.meta.dir, '../../../packages/strata-cli/cli.ts');

const bootstrap = join(import.meta.dir, '../../../src/bootstrap');

const MESSAGE = 'The Redis server behind REDIS_URL is 6.2; Strata requires Redis 8.12 or newer.';

async function run(
	command: 'start' | 'outbox:work' | 'queue:work',
): Promise<{ code: number; stderr: string }> {
	const root = await mkdtemp(join(tmpdir(), 'strata-boot-failure-'));

	try {
		if (command === 'start') {
			await writeFile(join(root, 'strata.config.ts'), 'export default { server: "./server.ts" };');
			// The generated entrypoint, over a boot that fails.
			await writeFile(
				join(root, 'server.ts'),
				`import { serveApplication } from ${JSON.stringify(join(bootstrap, 'application.ts'))};

await serveApplication(async () => {
  throw new Error(${JSON.stringify(MESSAGE)});
}, { exitOnFailure: true });
`,
			);
		} else {
			await writeFile(
				join(root, 'strata.config.ts'),
				'export default { application: "./app.ts" };',
			);
			await writeFile(
				join(root, 'app.ts'),
				`export async function bootstrapApp() {
  throw new Error(${JSON.stringify(MESSAGE)});
}
`,
			);
		}

		const child = Bun.spawn([process.execPath, cli, command], {
			cwd: root,
			env: { ...process.env, npm_command: '', STRATA_SUPERVISOR_PID: '' },
			stdout: 'pipe',
			stderr: 'pipe',
		});

		const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);

		return { code, stderr };
	} finally {
		await rm(root, { recursive: true, force: true });
	}
}

for (const command of ['start', 'outbox:work', 'queue:work'] as const) {
	test(`${command} prints only the boot failure's message`, async () => {
		const { code, stderr } = await run(command);

		expect(code).toBe(1);
		expect(stderr.trim()).toBe(MESSAGE);
	});
}
