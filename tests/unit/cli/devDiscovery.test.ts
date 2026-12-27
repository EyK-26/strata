import { expect, test } from 'bun:test';
import { link, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { devCommand } from '#cli/commands/dev';
import { watchDevDiscovery } from '#cli/devDiscovery';
import { runDevServer } from '#cli/devServer';

import { writeFakeApplication } from './fakeApplication';

const cliSource = join(import.meta.dir, '../../../packages/strata-framework/cli');

/**
 * Runs `strata dev` as the CLI does, through the dev server's own discovery seams, and records
 * each discovery root scan and change notification so a test can wait for discovery to settle.
 */
function observedDevDriver(): string {
	const source = (file: string) => JSON.stringify(join(cliSource, file));

	return `
import {appendFileSync} from "node:fs";
import {devCommand} from ${source('commands/dev.ts')};
import {scanDirectory,watchDevDiscovery} from ${source('devDiscovery.ts')};
import {runDevServer} from ${source('devServer.ts')};
import {resolveApp} from ${source('resolveApp.ts')};
const record=(line)=>appendFileSync("discovery",line+"\\n");
async function* scan(root){
  try{yield* scanDirectory(root);}finally{record("scan "+root);}
}
const watch=(app,onChange,signal)=>watchDevDiscovery(app,()=>{record("change");onChange();},signal,scan);
await devCommand(await resolveApp(process.cwd()),process.argv.slice(2),(app,args)=>runDevServer(app,args,{watch}));
`;
}

async function discovery(root: string): Promise<string[]> {
	try {
		return (await readFile(join(root, 'discovery'), 'utf8')).split('\n').filter(Boolean);
	} catch {
		return [];
	}
}

/**
 * Waits until a child is running and a whole discovery poll that began after it started has
 * ended without a change. One poll scans every root once; 2 x roots + 1 completed scans after a
 * point include one whole poll plus the first scan of the next, and a poll reports its change
 * before the next one starts. A change means another restart, so wait for that child too.
 */
async function settledDiscovery(root: string): Promise<void> {
	for (;;) {
		await until(async () => (await events(root)).at(-1)?.kind === 'start');
		const seen = await discovery(root);

		const roots = new Set(seen.filter((line) => line.startsWith('scan ')));

		const scans = seen.filter((line) => line.startsWith('scan ')).length;

		const changes = seen.filter((line) => line === 'change').length;

		await until(
			async () =>
				(await discovery(root)).filter((line) => line.startsWith('scan ')).length >=
				scans + 2 * roots.size + 1,
		);

		if ((await discovery(root)).filter((line) => line === 'change').length === changes) {
			return;
		}
	}
}

interface Event {
	kind: string;
	pid: number;
	signal?: string;
	markers?: string[];
}

async function events(root: string): Promise<Event[]> {
	try {
		const text = await readFile(join(root, 'events'), 'utf8');

		return text
			.trim()
			.split('\n')
			.filter(Boolean)
			.map((line) => JSON.parse(line));
	} catch {
		return [];
	}
}

async function until(predicate: () => Promise<boolean>): Promise<void> {
	const deadline = Date.now() + 6000;

	while (Date.now() < deadline) {
		if (await predicate()) {
			return;
		}

		await Bun.sleep(15);
	}

	throw new Error('Development child did not reach the expected state.');
}

function freePort(): number {
	const probe = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } });

	const { port } = probe;

	probe.stop(true);

	return port;
}

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
	test(`dev discovers new files, joins old children and preserves ${signal} teardown`, async () => {
		const root = await mkdtemp(join(tmpdir(), 'strata-dev-discovery-'));

		let child: Bun.Subprocess<'ignore', 'pipe', 'pipe'> | undefined;

		let observation: Promise<[number, string, string]> | undefined;

		try {
			await writeFakeApplication(root, 'commands.ts');
			await writeFile(
				join(root, 'commands.ts'),
				`
import {appendFile} from "node:fs/promises";
await appendFile("migration-events","import\\n");
export const migrations={
  async migrate(){await appendFile("migration-events","migrate\\n");},
  async rollback(){return 0;},
  async status(){return [];},
  async fresh(){},
};
`,
			);
			await writeFile(
				join(root, 'server.ts'),
				`
import {appendFileSync,closeSync,openSync} from "node:fs";
import {appendFile,unlink} from "node:fs/promises";
import {join} from "node:path";
import {pathToFileURL} from "node:url";
const keepAlive=setInterval(()=>{},1000);
const deadline=setTimeout(()=>process.exit(99),10000);
let draining=false;
for(const signal of ["SIGINT","SIGTERM"]){
  process.on(signal,async()=>{
    if(draining)return;
    draining=true;
    await appendFile("events",JSON.stringify({kind:"draining",pid:process.pid,signal})+"\\n");
    await Bun.sleep(80);
    await unlink("active");
    await appendFile("events",JSON.stringify({kind:"exit",pid:process.pid,signal})+"\\n");
    clearInterval(keepAlive);
    clearTimeout(deadline);
    process.exit(7);
  });
}
// A restart can arrive during the first async operation. Own shutdown before
// acquiring the exclusive marker and record ownership in the same turn.
closeSync(openSync("active","wx"));
appendFileSync("events",JSON.stringify({kind:"acquired",pid:process.pid})+"\\n");
const markers=[];
for(const directory of ["src/jobs","src/listeners","src/modules","src/db/migrations"]){
  try{
    for await(const file of new Bun.Glob("**/*.ts").scan({cwd:directory})){
      const entry=await import(pathToFileURL(join(process.cwd(),directory,file)).href);
      markers.push(entry.marker);
    }
  }catch(error){
    if(error.code!=="ENOENT")throw error;
  }
}
await appendFile("events",JSON.stringify({kind:"start",pid:process.pid,markers})+"\\n");
`,
			);
			const migrate = signal === 'SIGTERM';

			await writeFile(join(root, 'observed-dev.ts'), observedDevDriver());
			child = Bun.spawn(
				[process.execPath, '--no-env-file', 'observed-dev.ts', ...(migrate ? ['--migrate'] : [])],
				{
					cwd: root,
					stdin: 'ignore',
					stdout: 'pipe',
					stderr: 'pipe',
					timeout: 14000,
					killSignal: 'SIGKILL',
				},
			);
			observation = Promise.all([
				child.exited,
				new Response(child.stdout).text(),
				new Response(child.stderr).text(),
			]);

			await until(async () => (await events(root)).some((event) => event.kind === 'start'));

			const expected: string[] = [];

			for (const [directory, marker] of [
				['src/jobs/nested', 'job'],
				['src/listeners/nested', 'listener'],
				['src/modules/nested', 'module'],
				['src/db/migrations', 'migration'],
			] as const) {
				expected.push(marker);
				await mkdir(join(root, directory), { recursive: true });
				await writeFile(join(root, directory, 'new.ts'), `export const marker="${marker}";`);
				await until(async () =>
					(await events(root)).some(
						(event) =>
							event.kind === 'start' && expected.every((value) => event.markers?.includes(value)),
					),
				);
			}

			// Several additions while a restart drains must coalesce into serialized owners.
			const before = (await events(root)).filter((event) => event.kind === 'draining').length;

			await writeFile(join(root, 'src/jobs/nested/trigger.ts'), 'export const marker="trigger";');

			await until(
				async () =>
					(await events(root)).filter((event) => event.kind === 'draining').length > before,
			);
			await Promise.all(
				Array.from({ length: 12 }, (_, index) =>
					writeFile(
						join(root, `src/modules/nested/burst-${index}.ts`),
						`export const marker="burst-${index}";`,
					),
				),
			);
			await until(async () =>
				(await events(root)).some(
					(event) =>
						event.kind === 'start' &&
						event.markers?.includes('trigger') &&
						Array.from({ length: 12 }, (_, index) => `burst-${index}`).every((marker) =>
							event.markers?.includes(marker),
						),
				),
			);

			// A poll may still report the burst after a child that already saw those files booted;
			// signal only once discovery has settled, so the signal reaches the final child.
			await settledDiscovery(root);
			child.kill(signal);
			const [code, , stderr] = await observation;

			expect(code).toBe(7);
			expect(stderr).not.toContain('EEXIST');
			const history = await events(root);

			let previous: Event | undefined;

			for (const event of history) {
				// Discovery may signal the same child while it is still importing modules.
				// Exclusive ownership starts at lock acquisition, before those imports finish.
				if (event.kind === 'acquired') {
					if (previous) {
						expect(previous.kind).toBe('exit');
						expect(event.pid).not.toBe(previous.pid);
					}
				} else if (!previous) {
					throw new Error('Expected the child to acquire ownership before emitting events.');
				} else {
					expect(event.pid).toBe(previous.pid);
					expect(previous.kind).not.toBe('exit');
				}

				previous = event;
			}

			expect(history.at(-1)).toMatchObject({ kind: 'exit', signal });
			expect(await Bun.file(join(root, 'active')).exists()).toBe(false);

			// Every server start loads the application; only the CLI's own, once, migrates.
			const loads = (await readFile(join(root, 'migration-events'), 'utf8')).split('\n');

			expect(loads.filter((line) => line === 'migrate')).toHaveLength(migrate ? 1 : 0);
			expect(loads.indexOf('migrate')).toBe(migrate ? 1 : -1);
		} finally {
			if (child?.exitCode === null && child.signalCode === null) {
				child.kill('SIGTERM');
				await Bun.sleep(150);

				if (child.exitCode === null && child.signalCode === null) {
					child.kill('SIGTERM');
				}
			}

			await observation;
			await rm(root, { recursive: true, force: true });
		}
	}, 18000);
}

test('discovery polling ignores content edits and joins its timer on close', async () => {
	const root = await mkdtemp(join(tmpdir(), 'strata-dev-poll-'));

	const controller = new AbortController();

	let changes = 0;

	await mkdir(join(root, 'src/jobs'), { recursive: true });
	await writeFile(join(root, 'src/jobs/job.ts'), 'export const value=1;');
	const watcher = await watchDevDiscovery(
		{ root },
		() => {
			changes++;
		},
		controller.signal,
	);

	try {
		await writeFile(join(root, 'src/jobs/job.ts'), 'export const value=2;');
		await mkdir(join(root, 'outside'), { recursive: true });
		await writeFile(join(root, 'outside/hidden.ts'), 'export const value=4;');
		await symlink(join(root, 'outside'), join(root, 'src/jobs/linked'), 'dir');
		await Bun.sleep(350);
		expect(changes).toBe(0);
		await rm(join(root, 'src/jobs/job.ts'));
		await until(async () => changes === 1);
		// A new language file restarts too: languages are read at start.
		await mkdir(join(root, 'src/lang'), { recursive: true });
		await writeFile(join(root, 'src/lang/de.ts'), 'export default {};');
		await until(async () => changes === 2);
		controller.abort();
		await watcher.completion;
		await watcher.close();
		await writeFile(join(root, 'src/jobs/after.ts'), 'export const value=3;');
		await Bun.sleep(200);
		expect(changes).toBe(2);
	} finally {
		await watcher.close();
		await rm(root, { recursive: true, force: true });
	}
});

test('linking a watched file elsewhere, as an install in another project does, is no edit', async () => {
	const root = await mkdtemp(join(tmpdir(), 'strata-dev-link-'));

	const server = join(root, 'server.ts');

	await writeFile(server, 'export const value = 1;');

	let changes = 0;

	const watcher = await watchDevDiscovery(
		{ root, server },
		() => {
			changes++;
		},
		new AbortController().signal,
	);

	try {
		await link(server, join(root, 'elsewhere'));
		await Bun.sleep(500);
		expect(changes).toBe(0);
		await writeFile(server, 'export const value = 22;');
		await until(async () => changes === 1);
	} finally {
		await watcher.close();
		await rm(root, { recursive: true, force: true });
	}
});

test('dev rejects unsupported options before migration or spawning', async () => {
	await expect(devCommand({ root: '/', server: '/missing' }, ['--force'])).rejects.toThrow(
		'dev supports only --migrate and --no-typecheck.',
	);
});

test('dev natural child completion preserves status and removes its signal relays', async () => {
	const root = await mkdtemp(join(tmpdir(), 'strata-dev-exit-'));

	const sigint = () => {};

	const sigterm = () => {};

	process.on('SIGINT', sigint);
	process.on('SIGTERM', sigterm);
	const beforeInt = process.listeners('SIGINT');

	const beforeTerm = process.listeners('SIGTERM');

	try {
		expect(await runDevServer({ root }, ['--eval', 'process.exit(3)'])).toBe(3);
		expect(process.listeners('SIGINT')).toEqual(beforeInt);
		expect(process.listeners('SIGTERM')).toEqual(beforeTerm);
	} finally {
		process.off('SIGINT', sigint);
		process.off('SIGTERM', sigterm);
		await rm(root, { recursive: true, force: true });
	}
});

test('a stopped discovery owner never observes new files', async () => {
	const controller = new AbortController();

	controller.abort();
	const watcher = await watchDevDiscovery(
		{ root: tmpdir() },
		() => {
			throw new Error('an aborted discovery task cannot restart a child');
		},
		controller.signal,
	);

	await watcher.completion;
	await watcher.close();
});

test('a failed restart callback rejects discovery and close still joins it', async () => {
	const root = await mkdtemp(join(tmpdir(), 'strata-dev-change-'));

	const failure = new Error('restart failed');

	const watcher = await watchDevDiscovery(
		{ root },
		() => {
			throw failure;
		},
		new AbortController().signal,
	);

	try {
		await mkdir(join(root, 'src/jobs'), { recursive: true });
		await writeFile(join(root, 'src/jobs/job.ts'), 'export const value = 1;');
		await expect(watcher.completion).rejects.toBe(failure);
	} finally {
		await watcher.close();
		await rm(root, { recursive: true, force: true });
	}
});

test('dev serves on the forwarded address and gives each server a port of its own', async () => {
	const root = await mkdtemp(join(tmpdir(), 'strata-dev-forward-'));

	const script = `
import {writeFileSync} from "node:fs";
writeFileSync("seen",[process.env.HOST,process.env.PORT,process.env.STRATA_DEV_PORT].join(" "));
`;

	const port = freePort();

	try {
		const forward = { hostname: '127.0.0.1', port };

		expect(await runDevServer({ root }, ['--eval', script], { forward })).toBe(0);
		const [host, own, shown] = (await readFile(join(root, 'seen'), 'utf8')).split(' ');

		expect([host, shown]).toEqual(['127.0.0.1', String(port)]);
		expect(Number(own)).toBeGreaterThan(0);
		expect(Number(own)).not.toBe(port);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
}, 12000);

test('dev stops a changed server once it has answered the requests it was given', async () => {
	const root = await mkdtemp(join(tmpdir(), 'strata-dev-settle-'));

	// The first server answers its request when told to; the second ends at once.
	const script = `
import {appendFileSync,existsSync} from "node:fs";
const event=(kind)=>appendFileSync("events",JSON.stringify({kind})+"\\n");
if(existsSync("events"))process.exit(7);
process.on("SIGTERM",()=>{event("stop");process.exit(0);});
Bun.serve({hostname:process.env.HOST,port:process.env.PORT,async fetch(){
  event("request");
  while(!existsSync("answer"))await Bun.sleep(5);
  event("answer");
  return new Response("answered");
}});
process.send({type:"strata:ready"});
`;

	const port = freePort();

	let changed = () => {};

	const running = runDevServer({ root }, ['--eval', script], {
		forward: { hostname: '127.0.0.1', port },
		settleMs: 60_000,
		ready() {},
		watch: async (_app, onChange) => {
			changed = onChange;

			return { completion: new Promise(() => {}), close: async () => {} };
		},
	});

	const kinds = async () => (await events(root)).map(({ kind }) => kind);

	try {
		// The forwarder may not listen yet.
		const answer = until(async () =>
			fetch(`http://127.0.0.1:${port}`).then(
				async (response) => (await response.text()) === 'answered',
				() => false,
			),
		);

		await until(async () => (await kinds()).includes('request'));
		changed();
		// Long enough for a stop that did not wait to be seen.
		await Bun.sleep(200);
		await writeFile(join(root, 'answer'), '');
		await answer;
		expect(await running).toBe(7);
		expect(await kinds()).toEqual(['request', 'answer', 'stop']);
	} finally {
		await running.catch(() => {});
		await rm(root, { recursive: true, force: true });
	}
}, 12000);

test('dev joins a discovery restart and returns the replacement child status', async () => {
	const root = await mkdtemp(join(tmpdir(), 'strata-dev-join-'));

	const script = `
import {appendFileSync,existsSync} from "node:fs";
const replacement=existsSync("src/jobs/new.ts");
process.on("SIGTERM",()=>process.exit(0));
appendFileSync("events",JSON.stringify({kind:"start",pid:process.pid})+"\\n");
if(replacement)process.exit(23);
setTimeout(()=>process.exit(99),4000);
`;

	await mkdir(join(root, 'src/jobs'), { recursive: true });
	const running = runDevServer({ root }, ['--eval', script]);

	try {
		await until(async () => (await events(root)).length === 1);
		await writeFile(join(root, 'src/jobs/new.ts'), 'export const value = 2;');
		expect(await running).toBe(23);
		const history = await events(root);

		expect(history).toHaveLength(2);
		expect(history[0]?.pid).not.toBe(history[1]?.pid);
	} finally {
		await running.catch(() => {});
		await rm(root, { recursive: true, force: true });
	}
}, 12000);

test('an aborted scan closes its iterator before advancing to another directory', async () => {
	const controller = new AbortController();

	let visits = 0;

	let closed = false;

	const watcher = await watchDevDiscovery(
		{ root: tmpdir() },
		() => {
			throw new Error('an incomplete scan cannot publish');
		},
		controller.signal,
		async function* () {
			visits++;
			try {
				controller.abort();
				yield 'ignored.ts';
				throw new Error('iterator advanced after cancellation');
			} finally {
				closed = true;
			}
		},
	);

	await watcher.close();
	expect(visits).toBe(1);
	expect(closed).toBe(true);
});

test('unexpected discovery errors reach the owner during the initial scan', async () => {
	const failure = new Error('directory inaccessible');

	await expect(
		watchDevDiscovery(
			{ root: tmpdir() },
			() => {},
			new AbortController().signal,
			() => {
				throw failure;
			},
		),
	).rejects.toBe(failure);
});

test('dev resumes after a changed route stops a boot and disposes its resources', async () => {
	const root = await mkdtemp(join(tmpdir(), 'strata-dev-boot-recovery-'));

	const cli = join(cliSource, 'cli.ts');

	await mkdir(join(root, 'src/routes'), { recursive: true });

	const route = join(root, 'src/routes/api.ts');

	await writeFile(route, 'export const valid = true;');
	await writeFakeApplication(root);
	await writeFile(
		join(root, 'server.ts'),
		`
import {appendFile,open,unlink} from "node:fs/promises";
import {valid} from "./src/routes/api.ts";
const lock=await open("active","wx");
await lock.close();
try {
  if (!valid) {
    await appendFile("events","failed\\n");
    throw new Error("Route declaration is invalid.");
  }

  const keepAlive = setInterval(() => {}, 1000);
  const stopped = new Promise(resolve => {
    process.on("SIGTERM",resolve);
    process.on("SIGINT",resolve);
  });
  await appendFile("events","started\\n");
  await stopped;
  clearInterval(keepAlive);
} finally {
  await unlink("active");
  await appendFile("events","disposed\\n");
}
`,
	);

	const child = Bun.spawn([process.execPath, '--no-env-file', cli, 'dev'], {
		cwd: root,
		// `dev` listens on PORT itself; the default may be in use on this machine.
		env: { ...process.env, PORT: String(freePort()) },
		stdio: ['ignore', 'pipe', 'pipe'],
		timeout: 12000,
		killSignal: 'SIGKILL',
	});

	const output = Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
	]);

	const records = async () =>
		Bun.file(join(root, 'events'))
			.exists()
			.then((exists) => (exists ? Bun.file(join(root, 'events')).text() : ''));

	try {
		await until(async () => (await records()) === 'started\n');
		await writeFile(route, 'export const valid = false;');
		await until(async () => (await records()) === 'started\ndisposed\nfailed\ndisposed\n');
		expect(child.exitCode).toBeNull();
		expect(await Bun.file(join(root, 'active')).exists()).toBe(false);
		await writeFile(route, 'export const valid = true;');
		await until(async () => (await records()).endsWith('failed\ndisposed\nstarted\n'));
		child.kill('SIGTERM');
		expect(await child.exited).toBe(0);
		expect(await records()).toBe('started\ndisposed\nfailed\ndisposed\nstarted\ndisposed\n');
		expect((await output)[1]).toContain('Route declaration is invalid.');
	} catch (error) {
		child.kill('SIGTERM');
		await child.exited;
		throw new Error(
			`Development recovery failed with events ${JSON.stringify(await records())} and stderr ${JSON.stringify((await output)[1])}`,
			{ cause: error },
		);
	} finally {
		child.kill('SIGTERM');
		await child.exited;
		await output;
		await rm(root, { recursive: true, force: true });
	}
}, 15000);

test('dev exits when the package runner dies while it waits for an edit', async () => {
	const root = await mkdtemp(join(tmpdir(), 'strata-dev-runner-departed-'));

	let parentPid = 100;

	let parentPoll: (() => void) | undefined;

	let stopped = 0;

	const running = runDevServer(
		{ root, server: join(root, 'server.ts') },
		['--eval', 'process.exit(4)'],
		{
			supervision: {
				supervisorPid: 100,
				parentPid: () => parentPid,
				every(poll) {
					parentPoll = poll;

					return () => {
						parentPoll = undefined;
						stopped++;
					};
				},
			},
		},
	);

	try {
		await until(async () => parentPoll !== undefined && stopped === 1);
		parentPid = 1;
		parentPoll?.();
		expect(await running).toBe(4);
		expect(stopped).toBe(2);
		expect(parentPoll).toBeUndefined();
	} finally {
		parentPid = 1;
		parentPoll?.();
		await running;
		await rm(root, { recursive: true, force: true });
	}
});

test('revision discovery propagates invalid entry paths and stops on a failed snapshot', async () => {
	const controller = new AbortController();

	let notifications = 0;

	await expect(
		watchDevDiscovery(
			{ root: tmpdir(), server: 'invalid\u0000server.ts' },
			() => {
				notifications++;
			},
			controller.signal,
			scanWithoutEntries,
		),
	).rejects.toMatchObject({ code: 'ERR_INVALID_ARG_VALUE' });
	expect(notifications).toBe(0);
});

async function* scanWithoutEntries(): AsyncIterable<string> {
	yield* [];
}

test('revision discovery publishes a stable edit of an existing server entry', async () => {
	const root = await mkdtemp(join(tmpdir(), 'strata-dev-server-edit-'));

	const server = join(root, 'server.ts');

	await writeFile(server, 'export const version = 1;');

	let changes = 0;

	const watcher = await watchDevDiscovery(
		{ root, server },
		() => {
			changes++;
		},
		new AbortController().signal,
	);

	try {
		await writeFile(server, 'export const version = 2;');
		await until(async () => changes === 1);
	} finally {
		await watcher.close();
		await rm(root, { force: true, recursive: true });
	}
});
