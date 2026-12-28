import { createShutdownSignalPolicy, resolveSupervisorPid } from '#core/lifecycle/gracefulShutdown';

import type { StrataAppConfig } from './types.ts';

/** How often a command checks that the package runner that started it is still its parent. */
const PARENT_POLL_MS = 250;

/** The script `start` and `dev` run to serve the application. */
const SERVER_ENTRY = Bun.resolveSync('#cli/serveEntry', import.meta.dir);

type StopSignal = 'SIGINT' | 'SIGTERM';

function bunExecutable(): string {
	return process.execPath.includes('bun') ? process.execPath : 'bun';
}

/**
 * Calls `stop` for the first SIGINT or SIGTERM, or when the package runner that started this
 * process is gone, and `force` for a signal that asks a second time. Returns the function that
 * stops listening.
 */
function onStopRequest(
	supervisorPid: number | undefined,
	stop: (signal: StopSignal) => void,
	force: () => void,
): () => void {
	const classify = createShutdownSignalPolicy();

	const relays = (['SIGINT', 'SIGTERM'] as const).map((signal) => {
		const relay = () => {
			const decision = classify();

			if (decision === 'shutdown') {
				stop(signal);
			} else if (decision === 'force') {
				force();
			}
		};

		process.on(signal, relay);

		return () => process.off(signal, relay);
	});

	// A package runner (`bun run dev`) killed outright cannot relay a signal.
	const parent =
		supervisorPid === undefined
			? undefined
			: setInterval(() => {
					if (process.ppid !== supervisorPid) {
						clearInterval(parent);
						stop('SIGTERM');
					}
				}, PARENT_POLL_MS);

	parent?.unref();

	return () => {
		clearInterval(parent);

		for (const remove of relays) {
			remove();
		}
	};
}

interface BunChildOptions {
	readonly cwd: string;
	readonly environment: Readonly<Record<string, string | undefined>>;
	/** Called each time the child reports that its server is listening. */
	readonly ready?: () => void;
}

interface BunChild {
	/** The child's exit status, 128 plus the signal for one that a signal ended. */
	readonly exited: Promise<number>;
	/** Asks the child to stop, unless it was already asked, and waits for it. */
	stop(signal?: StopSignal): Promise<number>;
}

/** Runs Bun as a child that stops with this process: on a signal and on the runner's loss. */
function startBunChild(
	args: readonly string[],
	{ cwd, environment, ready }: BunChildOptions,
): BunChild {
	const supervisorPid = resolveSupervisorPid(environment, process.ppid);

	const child = Bun.spawn([bunExecutable(), ...args], {
		cwd,
		// The child stops gracefully when its parent is no longer this process.
		env: { ...environment, STRATA_SUPERVISOR_PID: String(process.pid) },
		stdin: 'inherit',
		stdout: 'inherit',
		stderr: 'inherit',
		...(ready
			? {
					ipc: (message: unknown) => {
						if (Reflect.get(Object(message), 'type') === 'strata:ready') {
							ready();
						}
					},
				}
			: {}),
	});

	let asked = false;

	// The child reads a later second signal as a demand to exit at once, so it is sent one.
	const ask = (signal: StopSignal) => {
		if (!asked) {
			asked = true;
			child.kill(signal);
		}
	};

	const release = onStopRequest(supervisorPid, ask, () => {
		child.kill('SIGKILL');
		process.exit(1);
	});

	const exited = child.exited.finally(release);

	return {
		exited,
		stop(signal = 'SIGTERM') {
			ask(signal);

			return exited;
		},
	};
}

async function spawnBun(app: Pick<StrataAppConfig, 'root'>, bunArgs: string[]): Promise<number> {
	return await startBunChild(bunArgs, { cwd: app.root, environment: process.env }).exited;
}

export type { BunChild };
export { bunExecutable, onStopRequest, SERVER_ENTRY, spawnBun, startBunChild };
