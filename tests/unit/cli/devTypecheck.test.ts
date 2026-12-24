import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { devCommand } from '../../../packages/strata-cli/src/commands/dev.ts';
import { runDevServer } from '../../../packages/strata-cli/src/devServer.ts';
import { diagnosticReporter, startTypecheck } from '../../../packages/strata-cli/src/typecheck.ts';
import { guardCompiler } from '../../../packages/strata-cli/src/typecheckGuard.ts';

let root = '';

beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), 'strata-typecheck-'));
});

afterEach(async () => {
	await rm(root, { force: true, recursive: true });
});

async function installTypeScript(): Promise<void> {
	await mkdir(join(root, 'node_modules'));
	await symlink(
		join(import.meta.dir, '../../../node_modules/typescript'),
		join(root, 'node_modules/typescript'),
		'dir',
	);
}

/** Collects printed lines and waits for the next one that matches. */
function printed() {
	const lines: string[] = [];

	let waiting: (() => void) | undefined;

	return {
		lines,
		print(line: string) {
			lines.push(line);
			waiting?.();
		},
		async until(expected: string) {
			while (!lines.includes(expected)) {
				await new Promise<void>((resolve) => {
					waiting = resolve;
				});
			}
		},
	};
}

test('prints one line per diagnostic when a pass ends, and says so when it is clean', () => {
	const output = printed();

	const accept = diagnosticReporter(output.print);

	accept('10:00:15 AM - Starting compilation in watch mode...');
	accept('');
	accept("src/a.ts(3,7): error TS2322: Type 'string' is not assignable to type 'number'.");
	accept("  Property 'x' is missing.");
	accept("error TS18003: No inputs were found in config file '/x/tsconfig.json'.");
	expect(output.lines).toEqual([]);
	accept('10:00:15 AM - Found 2 errors. Watching for file changes.');
	accept('10:00:16 AM - File change detected. Starting incremental compilation...');
	accept('10:00:16 AM - Found 0 errors. Watching for file changes.');

	expect(output.lines).toEqual([
		"src/a.ts:3: Type 'string' is not assignable to type 'number'.",
		"No inputs were found in config file '/x/tsconfig.json'.",
		'no type errors',
	]);
});

test('limits a long list and escapes terminal control characters', () => {
	const output = printed();

	const accept = diagnosticReporter(output.print);

	for (let line = 1; line <= 23; line++) {
		accept(`a.ts(${line},1): error TS1: bad \u001b[31m`);
	}

	accept('10:00:15 AM - Found 23 errors. Watching for file changes.');

	expect(output.lines).toHaveLength(21);
	expect(output.lines[0]).not.toContain('\u001b');
	expect(output.lines.at(-1)).toBe('3 more type errors');
});

test('runs only with both typescript and a tsconfig.json', async () => {
	expect(startTypecheck(root)).toBeUndefined();
	await writeFile(join(root, 'tsconfig.json'), '{}');
	expect(startTypecheck(root)).toBeUndefined();
	await rm(join(root, 'tsconfig.json'));
	await installTypeScript();
	expect(startTypecheck(root)).toBeUndefined();
});

test('reports an error, then a clean pass once it is fixed, and ends on stop', async () => {
	await installTypeScript();
	await writeFile(
		join(root, 'tsconfig.json'),
		'{"compilerOptions":{"strict":true},"include":["*.ts"]}',
	);
	await writeFile(join(root, 'a.ts'), 'export const a: number = "x";\n');
	const output = printed();

	const checking = startTypecheck(root, output.print);

	try {
		await output.until("a.ts:1: Type 'string' is not assignable to type 'number'.");
		await writeFile(join(root, 'a.ts'), 'export const a: number = 1;\n');
		await output.until('no type errors');
		expect(await Bun.file(join(root, 'a.js')).exists()).toBe(false);
	} finally {
		await checking?.stop();
	}

	// A stop that was asked for is not reported as the compiler failing.
	expect(output.lines.filter((line) => line.startsWith('Type checking stopped'))).toEqual([]);
}, 30_000);

test('says when the compiler ends by itself', async () => {
	await mkdir(join(root, 'node_modules/typescript/bin'), { recursive: true });
	await writeFile(join(root, 'node_modules/typescript/bin/tsc'), 'process.exit(3);\n');
	await writeFile(join(root, 'tsconfig.json'), '{}');
	const output = printed();

	const checking = startTypecheck(root, output.print);

	await output.until('Type checking stopped: tsc exited with code 3.');
	await checking?.stop();
});

/** A process that is gone, or a zombie, no longer runs. */
async function running(pid: number): Promise<boolean> {
	try {
		process.kill(pid, 0);
	} catch {
		return false;
	}

	const stat = await Bun.file(`/proc/${pid}/stat`)
		.text()
		.catch(() => '');

	return stat.slice(stat.lastIndexOf(')') + 2)[0] !== 'Z';
}

/** A stand-in `tsc` that records its process id and keeps watching until it is killed. */
async function installWatchingCompiler(): Promise<() => Promise<number>> {
	await mkdir(join(root, 'node_modules/typescript/bin'), { recursive: true });
	await writeFile(
		join(root, 'node_modules/typescript/bin/tsc'),
		`await Bun.write(${JSON.stringify(join(root, 'tsc.pid'))}, String(process.pid));\nsetInterval(() => {}, 1000);\n`,
	);
	await writeFile(join(root, 'tsconfig.json'), '{}');

	return async () => {
		for (;;) {
			const file = Bun.file(join(root, 'tsc.pid'));

			if ((await file.exists()) && file.size > 0) {
				return Number(await file.text());
			}

			await Bun.sleep(20);
		}
	};
}

async function gone(pid: number): Promise<void> {
	while (await running(pid)) {
		await Bun.sleep(20);
	}
}

test('a forced exit of the CLI ends the compiler through its exit hook', async () => {
	const compiler = await installWatchingCompiler();

	const before = process.listeners('exit');

	const output = printed();

	const checking = startTypecheck(root, output.print);

	try {
		const pid = await compiler();

		const hooks = process.listeners('exit').filter((hook) => !before.includes(hook));

		expect(hooks).toHaveLength(1);
		hooks[0]?.(0);
		await gone(pid);
		// Ending by a signal is not the compiler failing.
		expect(output.lines).toEqual([]);
	} finally {
		await checking?.stop();
	}

	expect(process.listeners('exit')).toEqual(before);
}, 30_000);

for (const signal of ['SIGHUP', 'SIGINT', 'SIGTERM'] as const) {
	test(`says nothing when ${signal} ends the compiler`, async () => {
		await mkdir(join(root, 'node_modules/typescript/bin'), { recursive: true });
		await writeFile(
			join(root, 'node_modules/typescript/bin/tsc'),
			`process.kill(process.pid, '${signal}');\nsetInterval(() => {}, 1000);\n`,
		);
		await writeFile(join(root, 'tsconfig.json'), '{}');
		const output = printed();

		const before = process.listeners('exit');

		const checking = startTypecheck(root, output.print);

		// The hook is removed once the check has ended.
		while (process.listeners('exit').length > before.length) {
			await Bun.sleep(20);
		}

		expect(output.lines).toEqual([]);
		await checking?.stop();
	}, 30_000);
}

test('the guard ends the compiler once its parent is another process', async () => {
	const compiler = await installWatchingCompiler();

	let parent = 41;

	const guarded = guardCompiler(
		41,
		[process.execPath, join(root, 'node_modules/typescript/bin/tsc')],
		() => parent,
	);

	const pid = await compiler();

	expect(await running(pid)).toBe(true);
	parent = 1;
	expect(await guarded).toBe(129);
	expect(await running(pid)).toBe(false);
}, 30_000);

test('the guard ends the compiler when it is told to end itself', async () => {
	const compiler = await installWatchingCompiler();

	const guarded = guardCompiler(process.ppid, [
		process.execPath,
		join(root, 'node_modules/typescript/bin/tsc'),
	]);

	const pid = await compiler();

	process.emit('SIGHUP', 'SIGHUP');
	expect(await guarded).toBe(129);
	expect(await running(pid)).toBe(false);
}, 30_000);

test('the guard answers with the exit code of a compiler that ends by itself', async () => {
	expect(await guardCompiler(process.ppid, [process.execPath, '-e', 'process.exit(3)'])).toBe(3);
});

const app = () => ({ root, server: 'server.ts' });

function recordingCheck(events: string[]) {
	return () => {
		events.push('check started');

		return {
			async stop() {
				events.push('check stopped');
			},
		};
	};
}

test('dev checks types only once the server listens, and stops with it', async () => {
	const events: string[] = [];

	const serve = async (...[, , host]: Parameters<typeof runDevServer>) => {
		events.push('server starting');
		host?.ready?.();
		host?.ready?.();
		events.push('server ran');

		return 0;
	};

	await devCommand(app(), [], serve, recordingCheck(events));
	expect(events).toEqual(['server starting', 'check started', 'server ran', 'check stopped']);

	events.length = 0;
	await devCommand(app(), ['--no-typecheck'], serve, recordingCheck(events));
	expect(events).toEqual(['server starting', 'server ran']);

	events.length = 0;
	const failing = async (...[, , host]: Parameters<typeof runDevServer>): Promise<number> => {
		host?.ready?.();
		throw new Error('server failed');
	};

	await expect(devCommand(app(), [], failing, recordingCheck(events))).rejects.toThrow(
		'server failed',
	);
	expect(events).toEqual(['check started', 'check stopped']);
});

test('dev checks types of a server that never reports after a while, never after it ended', async () => {
	const events: string[] = [];

	let started: (() => void) | undefined;

	const check = () => {
		started?.();

		return recordingCheck(events)();
	};

	const silent = () =>
		new Promise<number>((resolve) => {
			started = () => resolve(0);
		});

	await devCommand(app(), [], silent, check, 1);
	expect(events).toEqual(['check started', 'check stopped']);

	events.length = 0;
	let late: (() => void) | undefined;

	const quick = async (...[, , host]: Parameters<typeof runDevServer>) => {
		late = host?.ready;

		return 0;
	};

	await devCommand(app(), [], quick, recordingCheck(events));
	late?.();
	expect(events).toEqual([]);
});

test('the dev server hears that its child listens, and that a child ended without listening', async () => {
	let ready = 0;

	const child = [
		"process.send({ type: 'something else' })",
		"process.send('strata:ready')",
		"process.send({ type: 'strata:ready' })",
		'process.disconnect()',
	].join(';');

	expect(await runDevServer({ root }, ['--eval', child], { ready: () => ready++ })).toBe(0);
	// Once from the message, once from the exit.
	expect(ready).toBe(2);
});

test('stop returns, and the CLI can exit, when the guard was killed and left the compiler', async () => {
	await mkdir(join(root, 'node_modules/typescript/bin'), { recursive: true });
	await writeFile(
		join(root, 'node_modules/typescript/bin/tsc'),
		`await Bun.write(${JSON.stringify(join(root, 'pids'))}, process.ppid + ' ' + process.pid);\nsetInterval(() => {}, 1000);\n`,
	);
	await writeFile(join(root, 'tsconfig.json'), '{}');
	const module = join(import.meta.dir, '../../../packages/strata-cli/src/typecheck.ts');

	await writeFile(
		join(root, 'cli.ts'),
		`import { startTypecheck } from ${JSON.stringify(module)};
const checking = startTypecheck(${JSON.stringify(root)}, () => {});
const pids = () => Bun.file(${JSON.stringify(join(root, 'pids'))});
while (!(await pids().exists()) || pids().size === 0) await Bun.sleep(20);
process.kill(Number((await pids().text()).split(' ')[0]), 'SIGKILL');
await checking?.stop();
`,
	);
	const cli = Bun.spawn([process.execPath, join(root, 'cli.ts')], {
		stdout: 'ignore',
		// The orphan below would hold an inherited pipe open past a failure.
		stderr: 'ignore',
		timeout: 10_000,
		killSignal: 'SIGKILL',
	});

	try {
		expect(await cli.exited).toBe(0);
	} finally {
		cli.kill('SIGKILL');
		const [, compiler] = (await Bun.file(join(root, 'pids')).text()).split(' ');

		// The orphan this test made.
		process.kill(Number(compiler), 'SIGKILL');
	}
}, 20_000);
