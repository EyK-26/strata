import { expect, spyOn, test } from 'bun:test';
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { spawnBun, startBunChild } from '#cli/spawnBun';

import { writeFakeApplication } from '../../helpers/fakeApplication';

const cli = join(import.meta.dir, '../../../packages/strata-framework/cli/cli.ts');

for (const [command, signal] of [
	['start', 'SIGINT'],
	['start', 'SIGTERM'],
	['run server.ts', 'SIGINT'],
	['run server.ts', 'SIGTERM'],
] as const) {
	test(`${command} relays ${signal}, waits for draining and preserves the exit status`, async () => {
		const directory = await mkdtemp(join(tmpdir(), 'strata-signal-'));

		let child: Bun.Subprocess<'ignore', 'pipe', 'pipe'> | undefined;

		try {
			await Bun.write(
				join(directory, 'server.ts'),
				`
const keepAlive = setInterval(() => {}, 1000);
let draining = false;
process.on("${signal}", async () => {
  if (draining) return; draining = true;
  await Bun.sleep(150);
  await Bun.write("drained", "${signal}");
  clearInterval(keepAlive); process.exit(7);
});
await Bun.write("ready", "ready");`,
			);
			await writeFakeApplication(directory);
			child = Bun.spawn([process.execPath, '--no-env-file', cli, ...command.split(' ')], {
				cwd: directory,
				stdout: 'pipe',
				stderr: 'pipe',
				timeout: 5000,
				killSignal: 'SIGKILL',
			});
			const deadline = Date.now() + 3000;

			while (!(await Bun.file(join(directory, 'ready')).exists()) && Date.now() < deadline) {
				await Bun.sleep(10);
			}

			expect(await Bun.file(join(directory, 'ready')).exists()).toBe(true);
			child.kill(signal);
			const [exit, errors] = await Promise.all([child.exited, new Response(child.stderr).text()]);

			expect(exit).toBe(7);
			expect(errors).toBe('');
			expect(await readFile(join(directory, 'drained'), 'utf8')).toBe(signal);
		} finally {
			if (child?.exitCode === null && child.signalCode === null) {
				child.kill('SIGKILL');
			}

			await child?.exited;
			await rm(directory, { recursive: true, force: true });
		}
	});
}

test('child completion removes only its supervisor signal listeners', async () => {
	const sigint = () => {};

	const sigterm = () => {};

	process.on('SIGINT', sigint);
	process.on('SIGTERM', sigterm);
	const beforeSigint = process.listeners('SIGINT');

	const beforeSigterm = process.listeners('SIGTERM');

	try {
		expect(await spawnBun({ root: process.cwd() }, ['--eval', 'process.exit(3)'])).toBe(3);
		expect(process.listeners('SIGINT')).toEqual(beforeSigint);
		expect(process.listeners('SIGTERM')).toEqual(beforeSigterm);
	} finally {
		process.off('SIGINT', sigint);
		process.off('SIGTERM', sigterm);
	}
});

/** A child that records each signal it receives in `signals` and ends only when killed. */
async function listeningChild(directory: string, options: { supervisor?: string } = {}) {
	await Bun.write(
		join(directory, 'child.ts'),
		`import {appendFileSync} from "node:fs";
for (const signal of ["SIGINT","SIGTERM"]) process.on(signal,()=>appendFileSync("signals",signal+"\\n"));
setInterval(()=>{},1000);
await Bun.write("pid",String(process.pid));
await Bun.write("ready",[process.env.STRATA_SUPERVISOR_PID,process.env.MARKER,process.cwd()].join(" "));`,
	);
	const child = startBunChild(['child.ts'], {
		cwd: directory,
		environment: {
			...process.env,
			npm_command: '',
			MARKER: 'given',
			STRATA_SUPERVISOR_PID: options.supervisor,
		},
	});

	await written(join(directory, 'ready'));

	return child;
}

/** Upper bound only: the wait ends as soon as the file has content. */
async function written(path: string): Promise<string> {
	const deadline = Date.now() + 5000;

	while (!(await Bun.file(path).exists()) || Bun.file(path).size === 0) {
		if (Date.now() > deadline) {
			throw new Error(`Nothing was written to ${path}.`);
		}

		await Bun.sleep(10);
	}

	return await Bun.file(path).text();
}

async function inDirectory(run: (directory: string) => Promise<void>): Promise<void> {
	const directory = await realpath(await mkdtemp(join(tmpdir(), 'strata-child-')));

	try {
		await run(directory);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
}

test('a child runs in the given directory and environment, supervised by this process', async () => {
	await inDirectory(async (directory) => {
		const child = await listeningChild(directory);

		try {
			expect(await written(join(directory, 'ready'))).toBe(`${process.pid} given ${directory}`);
		} finally {
			process.emit('SIGINT');
			await written(join(directory, 'signals'));
			const stopped = child.stop();

			const exit = spyOn(process, 'exit').mockImplementation(() => undefined as never);

			const now = spyOn(performance, 'now').mockReturnValue(performance.now() + 2000);

			try {
				// A second signal, more than a second after the first, kills the child.
				process.emit('SIGTERM');
				expect(await stopped).toBe(137);
				expect(exit).toHaveBeenCalledWith(1);
			} finally {
				exit.mockRestore();
				now.mockRestore();
			}
		}
	});
});

test('a child is stopped once when the package runner is gone', async () => {
	await inDirectory(async (directory) => {
		// Not this process's parent: as after the loss of the runner named here.
		const child = await listeningChild(directory, { supervisor: String(process.ppid + 1) });

		try {
			expect(await written(join(directory, 'signals'))).toBe('SIGTERM\n');
			await Bun.sleep(600);
			expect(await Bun.file(join(directory, 'signals')).text()).toBe('SIGTERM\n');
		} finally {
			process.kill(Number(await written(join(directory, 'pid'))), 'SIGKILL');
			await child.exited;
		}
	});
});
