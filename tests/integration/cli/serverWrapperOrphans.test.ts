import { expect, test } from 'bun:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const cli = join(import.meta.dir, '../../../packages/strata-cli/cli.ts');

/** Upper bound only: each wait ends as soon as its condition holds. */
const DEADLINE_MS = 20_000;

async function until<T>(read: () => Promise<T | undefined>, what: string): Promise<T> {
	const deadline = Date.now() + DEADLINE_MS;

	while (Date.now() < deadline) {
		const value = await read();

		if (value !== undefined) {
			return value;
		}

		await Bun.sleep(50);
	}

	throw new Error(`Timed out waiting for ${what}.`);
}

/** A process that is gone or a zombie no longer runs code or holds its listening socket. */
async function running(pid: number): Promise<boolean> {
	try {
		process.kill(pid, 0);
	} catch {
		return false;
	}

	const stat = await readFile(`/proc/${pid}/stat`, 'utf8').catch(() => undefined);

	return stat === undefined || stat.slice(stat.lastIndexOf(')') + 2)[0] !== 'Z';
}

async function serves(port: number): Promise<boolean> {
	try {
		return (await fetch(`http://127.0.0.1:${port}/`)).ok;
	} catch {
		return false;
	}
}

for (const command of ['start', 'dev']) {
	test(`the ${command} server stops serving when its wrapper is killed with SIGKILL`, async () => {
		const root = await mkdtemp(join(tmpdir(), `strata-${command}-orphan-`));

		const ready = join(root, 'ready.json');

		let child: number | undefined;

		await writeFile(join(root, 'strata.config.ts'), 'export default { server: "./server.ts" };');
		await writeFile(
			join(root, 'server.ts'),
			`const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("ok") });
await Bun.write(${JSON.stringify(ready)}, JSON.stringify({ pid: process.pid, port: server.port }));
`,
		);
		const wrapper = Bun.spawn([process.execPath, cli, command], {
			cwd: root,
			env: { ...process.env, APP_ENV: 'local' },
			stdin: 'ignore',
			stdout: 'ignore',
			stderr: 'ignore',
		});

		try {
			const server = await until(async () => {
				const file = Bun.file(ready);

				return (await file.exists()) && file.size > 0
					? ((await file.json()) as { pid: number; port: number })
					: undefined;
			}, 'the server to listen');

			child = server.pid;
			expect(child).not.toBe(wrapper.pid);
			expect(await serves(server.port)).toBe(true);

			wrapper.kill('SIGKILL');
			expect(await wrapper.exited).not.toBe(0);
			await until(
				async () => ((await running(server.pid)) ? undefined : true),
				`orphaned ${command} server ${server.pid} to exit`,
			);
			expect(await serves(server.port)).toBe(false);
		} finally {
			wrapper.kill('SIGKILL');

			if (child !== undefined && (await running(child))) {
				process.kill(child, 'SIGKILL');
			}

			await rm(root, { recursive: true, force: true });
		}
	}, 60_000);
}
