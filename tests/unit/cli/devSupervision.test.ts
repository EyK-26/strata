/**
 * `bun strata dev`, `start` and `run` as a user drives them: real command line, real server
 * processes, real files and signals.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import {
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	readlink,
	realpath,
	rename,
	rm,
	writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { writeFakeApplication } from '../../helpers/fakeApplication';
import { unusedPort } from '../../helpers/freePort.ts';

const cli = join(import.meta.dir, '../../../packages/strata-framework/cli/cli.ts');

/** Serves the modules of src/values as they were when it started. */
const SERVER = `
import {appendFileSync,existsSync,readFileSync,unlinkSync} from "node:fs";
const values=[];
for await (const file of new Bun.Glob("**/*.ts").scan({cwd:"src/values"})) {
  values.push(file+"="+(await import(process.cwd()+"/src/values/"+file)).default);
}
const stubborn=existsSync("stubborn");
let stopping=0;
const server=Bun.serve({
  hostname:process.env.HOST||"127.0.0.1",
  port:Number(process.env.PORT||0),
  async fetch(request) {
    if (request.url.endsWith("/slow")) {
      appendFileSync("events","request\\n");
      while (!existsSync("answer")) await Bun.sleep(5);
    }
    const greeting=process.env.GREETING;
    return new Response(values.sort().join()+(greeting?" "+greeting:""));
  },
});
for (const signal of ["SIGINT","SIGTERM"]) process.on(signal,async()=>{
  appendFileSync("signals",Date.now()+"\\n");
  if (existsSync("runner")) {
    const runner=Number(readFileSync("runner","utf8"));
    unlinkSync("runner");
    process.kill(runner,"SIGKILL");
    // Ends at once: an exit takes long enough for dev to check on the runner first.
    process.kill(process.pid,"SIGKILL");
  }
  if (stubborn) return;
  // As serveApplication: a signal that comes back after a second demands an exit at once.
  if (stopping) {
    if (Date.now()-stopping > 1000) process.exit(1);
    return;
  }
  stopping=Date.now();
  await server.stop();
  await Bun.sleep(150);
  appendFileSync("events","exit "+signal+"\\n");
  process.exit(7);
});
appendFileSync("events","start "+process.pid+"\\n");
`;

/** Upper bound only: each wait ends as soon as its condition holds. */
async function until(what: string, holds: () => Promise<boolean>): Promise<void> {
	const deadline = Date.now() + 15_000;

	while (!(await holds())) {
		if (Date.now() > deadline) {
			throw new Error(`Timed out waiting for ${what}.`);
		}

		await Bun.sleep(25);
	}
}

/** The live processes working in `directory`. */
async function processesIn(directory: string): Promise<number[]> {
	const found: number[] = [];

	for (const entry of await readdir('/proc')) {
		const pid = Number(entry);

		if (!pid || (await readlink(`/proc/${pid}/cwd`).catch(() => '')) !== directory) {
			continue;
		}

		const stat = await readFile(`/proc/${pid}/stat`, 'utf8').catch(() => '');

		if (stat && stat.slice(stat.lastIndexOf(')') + 2)[0] !== 'Z') {
			found.push(pid);
		}
	}

	return found;
}

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) {
		await cleanup();
	}
});

async function application() {
	const root = await realpath(await mkdtemp(join(tmpdir(), 'strata-supervision-')));

	cleanups.push(async () => {
		for (const pid of await processesIn(root)) {
			process.kill(pid, 'SIGKILL');
		}

		await rm(root, { recursive: true, force: true });
	});
	await writeFakeApplication(root);
	await writeFile(join(root, 'server.ts'), SERVER);

	const write = async (file: string, value: string) => {
		await mkdir(dirname(join(root, file)), { recursive: true });
		await writeFile(join(root, file), `export default "${value}";\n`);
	};

	await write('src/values/a.ts', '1');

	const port = unusedPort();

	const launch = (command: string[], environment: Record<string, string> = {}) => {
		// Neither the runner of this test nor Bun's --no-orphans is part of what is tested.
		const { BUN_FEATURE_FLAG_NO_ORPHANS: _, npm_command: __, ...shell } = process.env;

		const child = Bun.spawn(command, {
			cwd: root,
			env: { ...shell, APP_ENV: 'local', PORT: String(port), ...environment },
			stdin: 'ignore',
			stdout: 'ignore',
			stderr: 'pipe',
		});

		const errors = new Response(child.stderr).text();

		cleanups.push(async () => {
			child.kill('SIGKILL');
			await child.exited;
		});

		return { child, errors };
	};

	const strata = (command: string, environment?: Record<string, string>) =>
		launch([process.execPath, cli, ...command.split(' ')], environment);

	const get = async () => {
		try {
			const response = await fetch(`http://127.0.0.1:${port}/`, {
				headers: { connection: 'close' },
			});

			return `${response.status} ${await response.text()}`;
		} catch {
			return 'refused';
		}
	};

	const serves = (values: string) =>
		until(`the server to serve ${values}`, async () => (await get()) === `200 ${values}`);

	const events = async () =>
		(await readFile(join(root, 'events'), 'utf8').catch(() => '')).split('\n').filter(Boolean);

	const gone = () =>
		until('every process to exit', async () => (await processesIn(root)).length === 0);

	return { root, port, write, launch, strata, get, serves, events, gone };
}

describe.skipIf(process.platform !== 'linux')('supervision', () => {
	const modes: [string, Record<string, string>][] = [
		['behind the forwarder', {}],
		['polling for changes', { STRATA_WATCH: 'poll' }],
		['with a HOST open to other machines', { HOST: '0.0.0.0' }],
	];

	for (const [mode, environment] of modes) {
		test(`dev ${mode} serves edits, new folders, atomic renames and moved folders`, async () => {
			const app = await application();

			app.strata('dev', environment);
			await app.serves('a.ts=1');
			await app.write('src/values/a.ts', '2');
			await app.serves('a.ts=2');
			await app.write('src/values/new/deep/b.ts', 'b');
			await app.serves('a.ts=2,new/deep/b.ts=b');
			await app.write('src/values/new/deep/b.ts', 'c');
			await app.serves('a.ts=2,new/deep/b.ts=c');
			await app.write('src/values/.draft', '3');
			await rename(join(app.root, 'src/values/.draft'), join(app.root, 'src/values/a.ts'));
			await app.serves('a.ts=3,new/deep/b.ts=c');
			await rename(join(app.root, 'src/values/new'), join(app.root, 'src/values/moved'));
			await app.serves('a.ts=3,moved/deep/b.ts=c');
			await app.write('src/values/moved/deep/b.ts', 'd');
			await app.serves('a.ts=3,moved/deep/b.ts=d');
			await rm(join(app.root, 'src/values/moved'), { recursive: true });
			await app.serves('a.ts=3');
		}, 60_000);
	}

	test('dev restarts for .env and for a resources folder made while it runs', async () => {
		const app = await application();

		app.strata('dev');
		await app.serves('a.ts=1');
		const starts = async () =>
			(await app.events()).filter((line) => line.startsWith('start')).length;

		for (const file of ['.env', 'resources/js/page.ts', 'resources/js/page.ts']) {
			const before = await starts();

			await app.write(file, String(before));
			await until(`a restart for ${file}`, async () => (await starts()) > before);
			await app.serves('a.ts=1');
		}
	}, 60_000);

	test('dev loses no request across restarts', async () => {
		const app = await application();

		app.strata('dev');
		await app.serves('a.ts=1');
		let edited = false;

		const answers: string[] = [];

		const traffic = (async () => {
			while (!edited) {
				answers.push(await app.get());
				await Bun.sleep(5);
			}
		})();

		try {
			for (const value of ['2', '3', '4']) {
				await app.write('src/values/a.ts', value);
				await app.serves(`a.ts=${value}`);
			}
		} finally {
			edited = true;
			await traffic;
		}

		expect(answers.length).toBeGreaterThan(10);
		expect(answers.filter((answer) => !answer.startsWith('200 '))).toEqual([]);
		// Each server ended before the next one started.
		const lives = (await app.events()).map((line) => line.split(' ')[0]);

		expect(lives.join()).toMatch(/^start(,exit,start){3,}$/);
	}, 60_000);

	test('dev answers a request the server already has, asking it once to stop', async () => {
		const app = await application();

		app.strata('dev');
		await app.serves('a.ts=1');
		const answer = fetch(`http://127.0.0.1:${app.port}/slow`).then(
			(response) => response.text(),
			() => 'broken off',
		);

		const signals = async () =>
			(await readFile(join(app.root, 'signals'), 'utf8').catch(() => ''))
				.split('\n')
				.filter(Boolean)
				.map(Number);

		await until('the request', async () => (await app.events()).includes('request'));
		const edited = Date.now();

		await app.write('src/values/a.ts', '2');
		await until('the server to be asked to stop', async () => (await signals()).length > 0);
		// The quiet time after an edit, then the pause for requests the server has yet to begin.
		expect(Number((await signals())[0]) - edited).toBeGreaterThanOrEqual(190);
		// Longer than the window in which a signal counts as the same request.
		await Bun.sleep(1200);
		await app.write('src/values/a.ts', '3');
		// Longer than an edit needs to reach a server.
		await Bun.sleep(600);
		await writeFile(join(app.root, 'answer'), '');
		expect(await answer).toBe('a.ts=1');
		expect(await signals()).toHaveLength(1);
		await app.serves('a.ts=3');
	}, 60_000);

	test('dev gives the next server the values an environment file has then', async () => {
		const app = await application();

		await writeFile(join(app.root, '.env'), 'GREETING=one\n');
		// The test runner's NODE_ENV would have Bun skip .env.local.
		app.strata('dev', { NODE_ENV: 'development' });
		await app.serves('a.ts=1 one');
		await writeFile(join(app.root, '.env'), 'GREETING=two\n');
		await app.serves('a.ts=1 two');
		await writeFile(join(app.root, '.env.local'), 'GREETING=local\n');
		await app.serves('a.ts=1 local');
	}, 60_000);

	test('dev keeps a value of the shell that an environment file repeats', async () => {
		const app = await application();

		// Bun prefers .env.development to .env, so only the shell's own value gives `one`.
		await writeFile(join(app.root, '.env'), 'GREETING=one\n');
		await writeFile(join(app.root, '.env.development'), 'GREETING=other\n');
		app.strata('dev', { NODE_ENV: 'development', GREETING: 'one' });
		await app.serves('a.ts=1 one');
		await app.write('src/values/a.ts', '2');
		await app.serves('a.ts=2 one');
	}, 60_000);

	test('dev answers 503 for a broken file and recovers with the next edit', async () => {
		const app = await application();

		const { child } = app.strata('dev');

		await app.serves('a.ts=1');
		await writeFile(join(app.root, 'src/values/a.ts'), 'export default (;\n');
		await until('a 503', async () => (await app.get()).startsWith('503 The new code failed'));
		expect(child.exitCode).toBeNull();
		await app.write('src/values/a.ts', '2');
		await app.serves('a.ts=2');
	}, 60_000);

	for (const command of ['start', 'dev']) {
		test(`${command}: a Ctrl+C that arrives twice stops the server in order`, async () => {
			const app = await application();

			const { child } = app.strata(command);

			await app.serves('a.ts=1');
			child.kill('SIGINT');
			await Bun.sleep(50);
			child.kill('SIGINT');
			expect(await child.exited).toBe(7);
			expect((await app.events()).at(-1)).toBe('exit SIGINT');
			await app.gone();
		}, 60_000);

		test(`${command}: a second signal after a second kills a server that does not stop`, async () => {
			const app = await application();

			await writeFile(join(app.root, 'stubborn'), '');
			const { child } = app.strata(command);

			await app.serves('a.ts=1');
			child.kill('SIGTERM');
			// Longer than the window in which a signal counts as the same request.
			await Bun.sleep(1200);
			expect(child.exitCode).toBeNull();
			expect(await app.get()).toBe('200 a.ts=1');
			child.kill('SIGTERM');
			expect(await child.exited).toBe(1);
			await app.gone();
		}, 60_000);
	}

	for (const state of ['serves', 'restarts', 'waits for an edit']) {
		test(`dev leaves nothing behind when its package runner is killed while it ${state}`, async () => {
			const app = await application();

			await writeFile(
				join(app.root, 'package.json'),
				JSON.stringify({ scripts: { dev: `"${process.execPath}" "${cli}" dev` } }),
			);

			if (state === 'waits for an edit') {
				await writeFile(join(app.root, 'src/values/a.ts'), 'export default (;\n');
			}

			const { child } = app.launch([process.execPath, 'run', 'dev']);

			await until(`the command that ${state}`, async () =>
				(await app.get()).startsWith(state === 'waits for an edit' ? '503' : '200'),
			);

			if (state === 'restarts') {
				// The server that is replaced kills the runner and ends, ahead of dev's next check.
				await writeFile(join(app.root, 'runner'), String(child.pid));
				await app.write('src/values/a.ts', '2');
			} else {
				child.kill('SIGKILL');
			}

			await child.exited;
			await app.gone();
		}, 60_000);
	}

	test('dev names the port when something else uses it', async () => {
		const app = await application();

		app.strata('start');
		await app.serves('a.ts=1');
		const { child, errors } = app.strata('dev');

		expect(await child.exited).toBe(1);
		expect(await errors).toContain('Stop what uses the port, or set PORT.');
	}, 60_000);
});
