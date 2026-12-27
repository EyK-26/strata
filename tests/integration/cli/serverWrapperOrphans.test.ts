import { expect, test } from 'bun:test';
import {
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	readlink,
	realpath,
	rm,
	symlink,
	writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { unusedPort } from '../../helpers/freePort';
import { writeFakeApplication } from '../../unit/cli/fakeApplication';

const cli = join(import.meta.dir, '../../../packages/strata-framework/cli/cli.ts');

const bootstrap = join(import.meta.dir, '../../../src/bootstrap');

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

function errorCode(error: unknown): unknown {
	return typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined;
}

interface ProcessProbe {
	/** `kill(pid, 0)`: throws ESRCH once no process has the id. */
	readonly signal: (pid: number) => void;
	/** `/proc/<pid>/stat`, or undefined when it cannot be read. */
	readonly stat: (pid: number) => Promise<string | undefined>;
}

const liveProcesses: ProcessProbe = {
	signal: (pid) => {
		process.kill(pid, 0);
	},
	stat: (pid) => readFile(`/proc/${pid}/stat`, 'utf8').catch(() => undefined),
};

/**
 * A process that is gone or a zombie no longer runs code or holds its listening socket. A stat
 * that cannot be read may belong to a process reaped after the first probe, so the process is
 * probed again rather than assumed to be running.
 */
async function running(pid: number, probe: ProcessProbe = liveProcesses): Promise<boolean> {
	const exists = () => {
		try {
			probe.signal(pid);

			return true;
		} catch (error) {
			if (errorCode(error) === 'ESRCH') {
				return false;
			}

			throw error;
		}
	};

	if (!exists()) {
		return false;
	}

	const stat = await probe.stat(pid);

	if (stat === undefined) {
		return exists();
	}

	return stat.slice(stat.lastIndexOf(')') + 2)[0] !== 'Z';
}

test('running() probes again when a process is reaped before its stat is read', async () => {
	const gone = Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' });

	const probe = (signals: readonly (Error | undefined)[], stat: string | undefined) => {
		const outcomes = [...signals];

		const calls: string[] = [];

		return {
			calls,
			probe: {
				signal: () => {
					calls.push('signal');
					const outcome = outcomes.shift();

					if (outcome) {
						throw outcome;
					}
				},
				stat: async () => {
					calls.push('stat');

					return stat;
				},
			} satisfies ProcessProbe,
		};
	};

	const reaped = probe([undefined, gone], undefined);

	expect(await running(7, reaped.probe)).toBe(false);
	expect(reaped.calls).toEqual(['signal', 'stat', 'signal']);

	const unreadable = probe([undefined, undefined], undefined);

	expect(await running(7, unreadable.probe)).toBe(true);
	expect(await running(7, probe([gone], undefined).probe)).toBe(false);
	expect(await running(7, probe([undefined], '7 (bun) Z 1').probe)).toBe(false);
	expect(await running(7, probe([undefined], '7 (a) b) S 1').probe)).toBe(true);

	const denied = Object.assign(new Error('kill EPERM'), { code: 'EPERM' });

	await expect(running(7, probe([denied], undefined).probe)).rejects.toBe(denied);
});

/** SIGKILLs a process still running; one reaped between the probe and the kill is gone. */
async function killIfRunning(pid: number): Promise<void> {
	if (!(await running(pid))) {
		return;
	}

	try {
		process.kill(pid, 'SIGKILL');
	} catch (error) {
		if (errorCode(error) !== 'ESRCH') {
			throw error;
		}
	}
}

async function serves(port: number): Promise<boolean> {
	try {
		return (await fetch(`http://127.0.0.1:${port}/`)).ok;
	} catch {
		return false;
	}
}

/** The live processes working in `directory`, with their command lines. */
async function processesIn(directory: string): Promise<{ pid: number; command: string }[]> {
	const found: { pid: number; command: string }[] = [];

	for (const entry of await readdir('/proc')) {
		const pid = Number(entry);

		if (
			Number.isInteger(pid) &&
			(await readlink(`/proc/${pid}/cwd`).catch(() => '')) === directory &&
			(await running(pid))
		) {
			const command = await readFile(`/proc/${pid}/cmdline`, 'utf8').catch(() => '');

			found.push({ pid, command: command.replaceAll('\0', ' ') });
		}
	}

	return found;
}

/** Finding the compiler's processes needs Linux's /proc. */
for (const signal of ['SIGKILL', 'SIGHUP'] as const) {
	test.skipIf(process.platform !== 'linux')(
		`dev leaves no type checker behind when ${signal} ends it`,
		async () => {
			const root = await realpath(await mkdtemp(join(tmpdir(), 'strata-dev-typecheck-')));

			await writeFakeApplication(root);
			// A file that always type-checks: only the compiler's life is under test.
			await writeFile(join(root, 'checked.ts'), 'export {};\n');
			await writeFile(join(root, 'tsconfig.json'), '{"include":["checked.ts"]}');
			await mkdir(join(root, 'node_modules'), { recursive: true });
			await symlink(
				join(import.meta.dir, '../../../node_modules/typescript'),
				join(root, 'node_modules/typescript'),
				'dir',
			);
			// Reports that it listens, which is what starts the check.
			await writeFile(
				join(root, 'server.ts'),
				`import { serveApplication } from ${JSON.stringify(join(bootstrap, 'application.ts'))};
import { loadApplicationConfig } from ${JSON.stringify(join(bootstrap, 'application/config.ts'))};

const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("ok") });
await serveApplication(async () => ({
  server,
  config: loadApplicationConfig({ ...process.env, DATABASE_URL: "postgres://unused@127.0.0.1/unused" }),
  application: { stop: async () => { await server.stop(); return { successful: true }; } },
}) as never);
`,
			);
			const { BUN_FEATURE_FLAG_NO_ORPHANS: _runnerNoOrphans, ...shell } = process.env;

			const wrapper = Bun.spawn([process.execPath, cli, 'dev'], {
				cwd: root,
				env: { ...shell, APP_ENV: 'local', PORT: String(unusedPort()) },
				stdin: 'ignore',
				stdout: 'pipe',
				stderr: 'ignore',
			});

			try {
				let output = '';

				// A finished first pass: the compiler is up and watching.
				for await (const chunk of wrapper.stdout) {
					output += new TextDecoder().decode(chunk);

					if (output.includes('no type errors')) {
						break;
					}
				}

				expect(output).toContain('no type errors');
				expect(
					(await processesIn(root)).filter((entry) => entry.command.includes('--watch')),
				).not.toEqual([]);

				wrapper.kill(signal);
				await wrapper.exited;
				await until(
					async () => ((await processesIn(root)).length ? undefined : true),
					'the server and the type checker to exit',
				);
			} finally {
				wrapper.kill('SIGKILL');

				for (const { pid } of await processesIn(root)) {
					await killIfRunning(pid);
				}

				await rm(root, { recursive: true, force: true });
			}
		},
		60_000,
	);
}

for (const command of ['start', 'dev']) {
	test(`the ${command} server shuts down gracefully when its wrapper is killed with SIGKILL`, async () => {
		const root = await mkdtemp(join(tmpdir(), `strata-${command}-orphan-`));

		const ready = join(root, 'ready.json');

		const journal = join(root, 'shutdown.log');

		let child: number | undefined;

		let exited = false;

		await writeFakeApplication(root);
		// The generated entrypoint's path: serveApplication over the boot environment's config.
		// Its owner records the graceful stop; an exit hook records how the process ended.
		await writeFile(
			join(root, 'server.ts'),
			`import { appendFileSync } from "node:fs";
import { serveApplication } from ${JSON.stringify(join(bootstrap, 'application.ts'))};
import { loadApplicationConfig } from ${JSON.stringify(join(bootstrap, 'application/config.ts'))};

const record = (line: string) => appendFileSync(${JSON.stringify(journal)}, line + "\\n");
const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("ok") });
process.on("exit", (code) => record("exit " + code));
await serveApplication(async () => ({
  server,
  config: loadApplicationConfig({ ...process.env, DATABASE_URL: "postgres://unused@127.0.0.1/unused" }),
  application: {
    stop: async ({ reason }: { reason: string }) => {
      await server.stop();
      record("stopped " + reason);
      return { successful: true };
    },
  },
}) as never);
await Bun.write(${JSON.stringify(ready)}, JSON.stringify({ pid: process.pid, port: server.port }));
`,
		);
		// `bun test --no-orphans` (the coverage gate) exports BUN_FEATURE_FLAG_NO_ORPHANS, and a
		// wrapper inheriting it would have Bun kill the server outright the moment the wrapper
		// dies. Start the wrapper as a shell would, so its own supervision is what is tested.
		const { BUN_FEATURE_FLAG_NO_ORPHANS: _runnerNoOrphans, ...shell } = process.env;

		const wrapper = Bun.spawn([process.execPath, cli, command], {
			cwd: root,
			env: { ...shell, APP_ENV: 'local', PORT: String(unusedPort()) },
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
			// Its id may be reused from here on, so cleanup must not signal it.
			exited = true;
			expect(await serves(server.port)).toBe(false);
			// The owner stopped before the process exited, with the signal path's exit code.
			expect((await readFile(journal, 'utf8')).split('\n')).toEqual([
				'stopped SIGNAL',
				'exit 0',
				'',
			]);
		} finally {
			wrapper.kill('SIGKILL');

			if (child !== undefined && !exited) {
				await killIfRunning(child);
			}

			await rm(root, { recursive: true, force: true });
		}
	}, 60_000);
}
