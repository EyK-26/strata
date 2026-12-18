import { expect, test } from 'bun:test';
import { type ChildProcess, spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * Long-running commands as a generated app runs them: through a package runner (`bun run start`,
 * `bun run queue:work`), in a process group of their own, as a terminal or systemd starts them.
 * A Ctrl-C reaches every process in the group and `bun run` forwards it again, so each process
 * receives one request twice. The runner itself can also be killed outright.
 */

const cli = join(import.meta.dir, '../../../packages/strata-cli/cli.ts');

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

		await Bun.sleep(25);
	}

	throw new Error(`Timed out waiting for ${what}.`);
}

/** Whether a process with the id still runs code; a zombie or a missing process does not. */
async function running(pid: number): Promise<boolean> {
	const stat = await readFile(`/proc/${pid}/stat`, 'utf8').catch(() => undefined);

	return stat !== undefined && stat.slice(stat.lastIndexOf(')') + 2)[0] !== 'Z';
}

async function journal(root: string): Promise<string[]> {
	return (await readFile(join(root, 'journal.log'), 'utf8').catch(() => '')).split('\n');
}

/**
 * Counts the shutdown signals the process receives, and holds a graceful stop open until it has
 * seen `EXPECTED_SIGNALS` of them: a process that treated a repeated delivery as a second request
 * would exit before the stop finishes.
 *
 * The kernel merges a signal that arrives while the same one is still pending, so the group's
 * delivery and the runner's relay can reach the process as one. After handling the first delivery,
 * the process therefore sends itself the repeat, as the runner's relay would: the repeat is
 * delivered on its own, during the held stop, however the two original deliveries were timed.
 */
const signalJournal = `
import { appendFileSync } from "node:fs";

const record = (line: string) => appendFileSync(process.env.JOURNAL!, line + "\\n");
const expected = Number(process.env.EXPECTED_SIGNALS);
let received = 0;
const all = Promise.withResolvers<void>();
if (expected === 0) all.resolve();
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    if (++received === 1 && expected === 2) process.kill(process.pid, signal);
    if (received === expected) all.resolve();
  });
}
process.on("exit", (code) => record("exit " + code));
export const stopped = async (reason: string) => {
  await all.promise;
  record("stopped " + reason);
};
`;

async function project(kind: 'start' | 'queue:work', expectedSignals: number) {
	const root = await mkdtemp(join(tmpdir(), `strata-runner-${kind.replace(':', '-')}-`));

	await writeFile(join(root, 'journal.ts'), signalJournal);
	await writeFile(
		join(root, 'package.json'),
		JSON.stringify({
			name: 'runner-fixture',
			private: true,
			scripts: { [kind]: `bun ${JSON.stringify(cli)} ${kind}` },
		}),
	);

	if (kind === 'start') {
		await writeFile(join(root, 'strata.config.ts'), 'export default { server: "./server.ts" };');
		// The generated entrypoint's path: serveApplication over the boot environment's config.
		await writeFile(
			join(root, 'server.ts'),
			`import { serveApplication } from ${JSON.stringify(join(bootstrap, 'application.ts'))};
import { loadApplicationConfig } from ${JSON.stringify(join(bootstrap, 'application/config.ts'))};
import { stopped } from "./journal.ts";

const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("ok") });
await serveApplication(async () => ({
  server,
  config: loadApplicationConfig({ ...process.env, DATABASE_URL: "postgres://unused@127.0.0.1/unused" }),
  application: {
    stop: async ({ reason }: { reason: string }) => {
      await stopped(reason);
      await server.stop();
      return { successful: true };
    },
  },
}) as never);
await Bun.write("ready.json", JSON.stringify({ pid: process.pid, parent: process.ppid }));
`,
		);
	} else {
		await writeFile(join(root, 'strata.config.ts'), 'export default { application: "./app.ts" };');
		// A worker application whose polling runs until its owner stops it.
		await writeFile(
			join(root, 'app.ts'),
			`import { stopped } from "./journal.ts";

export async function bootstrapApp() {
  const polling = Promise.withResolvers<void>();
  let stopping: Promise<{ successful: true; snapshot: { errors: [] } }> | undefined;
  return {
    config: { shutdownTimeoutMs: 10_000 },
    application: {
      // Every caller awaits the same stop, as an application owner's stop does.
      stop: () =>
        (stopping ??= (async () => {
          await stopped("WORKER");
          polling.resolve();
          return { successful: true, snapshot: { errors: [] } };
        })()),
    },
    worker: {
      start: async () => {
        await Bun.write("ready.json", JSON.stringify({ pid: process.pid, parent: process.pid }));
        await polling.promise;
      },
      processNext: async () => false,
      connectionMetrics: () => undefined,
    },
  };
}
export const createApp = bootstrapApp;
`,
		);
	}

	// `bun test --no-orphans` exports BUN_FEATURE_FLAG_NO_ORPHANS; a runner inheriting it would
	// have Bun kill its children outright. Start the runner as a shell would.
	const { BUN_FEATURE_FLAG_NO_ORPHANS: _noOrphans, ...shell } = process.env;

	const runner = spawn(process.execPath, ['run', kind], {
		cwd: root,
		detached: true,
		stdio: 'ignore',
		env: {
			...shell,
			APP_ENV: 'local',
			JOURNAL: join(root, 'journal.log'),
			EXPECTED_SIGNALS: String(expectedSignals),
			SHUTDOWN_TIMEOUT_MS: '10000',
		},
	});

	const exited = new Promise<number | null>((resolve) => {
		runner.on('exit', (code) => resolve(code));
	});

	const ready = await until(async () => {
		const file = Bun.file(join(root, 'ready.json'));

		return (await file.exists()) && file.size > 0
			? ((await file.json()) as { pid: number; parent: number })
			: undefined;
	}, `${kind} to start`);

	// For `start`, the supervisor between the runner and the server; for a worker, the worker.
	return { root, runner, exited, pid: ready.pid, command: ready.parent };
}

async function cleanup(root: string, runner: ChildProcess, pids: readonly number[]) {
	for (const pid of [runner.pid, ...pids]) {
		if (pid !== undefined && (await running(pid))) {
			process.kill(pid, 'SIGKILL');
		}
	}

	await rm(root, { recursive: true, force: true });
}

for (const kind of ['start', 'queue:work'] as const) {
	// The server receives the group's signal and its supervisor's relay; the worker receives the
	// group's signal and the runner's forwarded copy.
	test(`one Ctrl-C to the process group of \`bun run ${kind}\` drains and exits 0`, async () => {
		const { root, runner, exited, pid } = await project(kind, 2);

		try {
			process.kill(-(runner.pid ?? 0), 'SIGINT');
			expect(await exited).toBe(0);
			await until(async () => ((await running(pid)) ? undefined : true), `${kind} to exit`);
			expect(await journal(root)).toEqual([
				`stopped ${kind === 'start' ? 'SIGNAL' : 'WORKER'}`,
				'exit 0',
				'',
			]);
		} finally {
			await cleanup(root, runner, [pid]);
		}
	}, 60_000);

	test(`\`${kind}\` drains and exits when its \`bun run\` runner is killed with SIGKILL`, async () => {
		const { root, runner, exited, pid, command } = await project(kind, 0);

		try {
			runner.kill('SIGKILL');
			expect(await exited).toBeNull();
			await until(async () => ((await running(pid)) ? undefined : true), `${kind} to exit`);
			await until(
				async () => ((await running(command)) ? undefined : true),
				`the ${kind} command to exit`,
			);
			expect(await journal(root)).toEqual([
				`stopped ${kind === 'start' ? 'SIGNAL' : 'WORKER'}`,
				'exit 0',
				'',
			]);
		} finally {
			await cleanup(root, runner, [pid, command]);
		}
	}, 60_000);
}
