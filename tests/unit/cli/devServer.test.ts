import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import * as fs from 'node:fs';
import { link, mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { runDevServer } from '#cli/devServer';
import { watchApplication } from '#cli/watchApplication';

let root = '';

const ends: (() => void)[] = [];

beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), 'strata-dev-server-'));
});

afterEach(async () => {
	for (const end of ends.splice(0)) {
		end();
	}

	await rm(root, { recursive: true, force: true });
});

async function write(file: string, text = file): Promise<void> {
	await mkdir(dirname(join(root, file)), { recursive: true });
	await writeFile(join(root, file), text);
}

/** Upper bound only: each wait ends as soon as its condition holds. */
async function until(holds: () => boolean | Promise<boolean>): Promise<void> {
	const deadline = Date.now() + 8000;

	while (!(await holds())) {
		if (Date.now() > deadline) {
			throw new Error('Timed out.');
		}

		await Bun.sleep(15);
	}
}

/** `quiet` is longer than a change needs to be reported. */
for (const [mode, poll, quiet] of [
	['events', false, 400],
	['polling', true, 1500],
] as const) {
	test(`${mode}: source and environment files are watched, others are not`, async () => {
		let changes = 0;

		await write('src/a.ts');
		await write('outside/linked.ts');

		// Polling must do without the system's events.
		if (poll) {
			const events = spyOnWatch(() => {
				throw exhausted('ENOSPC');
			});

			ends.push(() => events.mockRestore());
		}

		await symlink(join(root, 'outside'), join(root, 'src/linked'), 'dir');
		ends.push(
			await watchApplication(root, () => changes++, {
				poll,
				failed: (error) => {
					throw error;
				},
			}),
		);

		const reported = async (change: () => Promise<unknown>) => {
			const before = changes;

			await change();
			await until(() => changes > before);
		};

		await reported(() => write('src/a.ts', 'edited'));
		await reported(() => write('src/new/deep/b.ts'));
		await reported(() => rename(join(root, 'src/new'), join(root, 'src/moved')));
		await reported(() => write('src/moved/deep/b.ts', 'edited'));
		await reported(() => rm(join(root, 'src/moved'), { recursive: true }));
		// A folder's name may look like that of a file.
		await write('staged/v1.2/c.ts');
		await reported(() => rename(join(root, 'staged/v1.2'), join(root, 'src/v1.2')));
		await reported(() => write('src/v1.2/c.ts', 'edited'));
		await reported(() => write('.env'));
		await reported(() => write('.env.local'));
		// Folders that did not exist at the start, or are replaced.
		await reported(() => write('resources/js/page.tsx'));
		await reported(() => write('resources/js/page.tsx', 'edited'));
		await reported(() => rm(join(root, 'src'), { recursive: true }));
		await reported(() => write('src/again.ts'));
		await reported(() => write('src/again.ts', 'edited'));

		await Bun.sleep(quiet);
		const before = changes;

		await write('README.md');
		await write('src/.a.ts.swp');
		await write('src/notes.md');
		await write('outside/linked.ts', 'edited');
		// What installing the same package in another project does to a file.
		await link(join(root, 'src/again.ts'), join(root, 'elsewhere'));
		await Bun.sleep(quiet);
		expect(changes).toBe(before);

		for (const end of ends.splice(0)) {
			end();
		}

		await write('src/again.ts', 'after the end');
		await Bun.sleep(quiet);
		expect(changes).toBe(before);
	}, 60_000);
}

for (const poll of [false, true]) {
	test(`a src that is a link is watched ${poll ? 'by polling' : 'with events'}`, async () => {
		let changes = 0;

		await write('real/deep/a.ts');
		await symlink(join(root, 'real'), join(root, 'src'), 'dir');
		ends.push(await watchApplication(root, () => changes++, { poll, failed() {} }));
		await write('src/deep/a.ts', 'edited');
		await until(() => changes > 0);
	});
}

test('writes close together are reported once', async () => {
	let changes = 0;

	await write('src/a.ts');
	ends.push(await watchApplication(root, () => changes++, { failed() {} }));

	for (let index = 0; index < 10; index++) {
		await write(`src/burst-${index}.ts`);
	}

	await until(() => changes > 0);
	await Bun.sleep(300);
	expect(changes).toBe(1);
});

test('a directory that cannot be watched fails the watch', async () => {
	await expect(
		watchApplication(join(root, 'missing'), () => {}, { failed() {} }),
	).rejects.toMatchObject({ code: 'ENOENT' });
});

test('a folder that cannot be read fails the poll', async () => {
	await symlink('src', join(root, 'src'));
	await expect(watchApplication(root, () => {}, { poll: true, failed() {} })).rejects.toMatchObject(
		{ code: 'ELOOP' },
	);
});

/** Inside a user namespace of its own, where the limits can be lowered. */
const namespaced = Bun.spawnSync(['unshare', '-Ur', 'true']).success;

const cli = join(import.meta.dir, '../../../packages/strata-framework/cli/watchApplication');

for (const [limit, value] of [
	['max_inotify_watches', 3],
	['max_inotify_instances', 0],
] as const) {
	test.skipIf(!namespaced)(`an exhausted ${limit} is named, with the way around it`, async () => {
		for (let folder = 0; folder < 10; folder++) {
			await mkdir(join(root, `src/${folder}`), { recursive: true });
		}

		await write(
			'watch.ts',
			`import { watchApplication } from ${JSON.stringify(cli)};
const failed = (error) => { console.log(error.message); process.exit(0); };
await watchApplication(process.cwd(), () => {}, { failed }).catch(failed);
setTimeout(() => process.exit(1), 5000);
`,
		);
		const child = Bun.spawnSync(
			[
				'unshare',
				'-Ur',
				'sh',
				'-c',
				`echo ${value} > /proc/sys/user/${limit} && exec "$0" watch.ts`,
				process.execPath,
			],
			{ cwd: root },
		);

		expect(child.stdout.toString()).toMatch(
			/^Cannot watch for changes because a system limit is reached \(fs\.inotify\.[^\n]+\): raise it or set STRATA_WATCH=poll\.\n$/,
		);
	});
}

test('dev ends with a server that exits cleanly and leaves no signal listener', async () => {
	const before = [process.listeners('SIGINT'), process.listeners('SIGTERM')];

	expect(await runDevServer(root, ['--eval', 'process.exit(0)'])).toBe(0);
	expect([process.listeners('SIGINT'), process.listeners('SIGTERM')]).toEqual(before);
});

test('dev serves on the forwarded address and gives the server a port of its own', async () => {
	const probe = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } });

	const { port } = probe;

	probe.stop(true);
	const script = `await Bun.write("seen",[process.env.HOST,process.env.PORT,process.env.STRATA_DEV_PORT].join(" "))`;

	expect(
		await runDevServer(root, ['--eval', script], { forward: { hostname: '127.0.0.1', port } }),
	).toBe(0);
	const [host, own, shown] = (await readFile(join(root, 'seen'), 'utf8')).split(' ');

	expect([host, shown]).toEqual(['127.0.0.1', String(port)]);
	expect(Number(own)).toBeGreaterThan(0);
	expect(Number(own)).not.toBe(port);
});

/** A server that fails until src/ok.ts exists, then stays; it records each start. */
const FAILS_FIRST = `
import {existsSync,appendFileSync} from "node:fs";
if (existsSync("src/ok.ts")) {
  process.on("SIGTERM",()=>process.exit(5));
  setInterval(()=>{},1000);
  appendFileSync("events","start\\n");
} else {
  appendFileSync("events","start\\n");
  process.exit(4);
}
`;

const starts = async () =>
	(await readFile(join(root, 'events'), 'utf8').catch(() => '')).split('\n').length - 1;

test('dev waits for an edit after a failed server, and a signal ends the wait', async () => {
	const error = spyOn(console, 'error').mockImplementation(() => {});

	await mkdir(join(root, 'src'));

	try {
		const running = runDevServer(root, ['--eval', FAILS_FIRST]);

		await until(() => error.mock.calls.length === 1);
		process.emit('SIGINT');
		expect(await running).toBe(4);
		expect(await starts()).toBe(1);

		const again = runDevServer(root, ['--eval', FAILS_FIRST]);

		await until(() => error.mock.calls.length === 2);
		await write('src/ok.ts');
		await until(async () => (await starts()) === 3);
		process.emit('SIGTERM');
		expect(await again).toBe(5);
	} finally {
		error.mockRestore();
	}
});

test('a signal while there is no server ends dev, and a later one the process', async () => {
	const error = spyOn(console, 'error').mockImplementation(() => {});

	const exit = spyOn(process, 'exit').mockImplementation(() => undefined as never);

	let now = 0;

	const clock = spyOn(performance, 'now').mockImplementation(() => now);

	try {
		const running = runDevServer(root, ['--eval', 'process.exit(4)']);

		await until(() => error.mock.calls.length === 1);
		process.emit('SIGTERM');
		process.emit('SIGTERM');
		expect(exit).not.toHaveBeenCalled();
		now = 1000;
		process.emit('SIGINT');
		expect(exit).toHaveBeenCalledWith(1);
		expect(await running).toBe(4);
	} finally {
		error.mockRestore();
		exit.mockRestore();
		clock.mockRestore();
	}
});

test('dev restarts the server behind its address after an edit', async () => {
	await mkdir(join(root, 'src'));
	const probe = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } });

	const { port } = probe;

	probe.stop(true);
	const running = runDevServer(root, ['--eval', FAILS_FIRST], {
		forward: { hostname: '127.0.0.1', port },
	});

	const error = spyOn(console, 'error').mockImplementation(() => {});

	try {
		await until(() => error.mock.calls.length === 1);
		await write('src/ok.ts');
		await until(async () => (await starts()) === 2);
		await write('src/ok.ts', 'edited');
		await until(async () => (await starts()) === 3);
	} finally {
		process.emit('SIGTERM');
		error.mockRestore();
	}

	expect(await running).toBe(5);
});

/** The system's watch call, failing or recorded as a test says. */
function spyOnWatch(behave: (watcher: fs.FSWatcher, call: number) => void) {
	const { watch } = fs;

	let calls = 0;

	return spyOn(fs, 'watch').mockImplementation(((...args: Parameters<typeof watch>) => {
		const watcher = watch(...args);

		behave(watcher, ++calls);

		return watcher;
	}) as typeof watch);
}

const exhausted = (code: string) => Object.assign(new Error('watch'), { code });

test('dev ends with the limit named when watching fails while it runs', async () => {
	let first: fs.FSWatcher | undefined;

	const watch = spyOnWatch((watcher) => {
		first ??= watcher;
	});

	try {
		const running = runDevServer(root, ['--eval', 'setInterval(()=>{},1000)']);

		const failed = expect(running).rejects.toThrow('fs.inotify.max_user_watches');

		await until(() => first !== undefined);
		first?.emit('error', exhausted('ENOSPC'));
		await failed;
	} finally {
		watch.mockRestore();
	}
});

test('a watch that cannot start, at once or for a new folder, is reported', async () => {
	const failures: unknown[] = [];

	const options = { failed: (error: unknown) => void failures.push(error) };

	let watch = spyOnWatch((watcher) => {
		watcher.close();
		throw exhausted('EMFILE');
	});

	try {
		await expect(watchApplication(root, () => {}, options)).rejects.toThrow(
			'fs.inotify.max_user_instances',
		);
		watch.mockRestore();
		watch = spyOnWatch((watcher, call) => {
			if (call > 1) {
				watcher.close();
				throw exhausted('ENOSPC');
			}
		});
		ends.push(await watchApplication(root, () => {}, options));
		await mkdir(join(root, 'src'));
		await until(() => failures.length > 0);
		expect(String(failures[0])).toContain('fs.inotify.max_user_watches');
	} finally {
		watch.mockRestore();
	}
});
