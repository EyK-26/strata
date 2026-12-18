/**
 * Owned child processes for the verification scripts.
 *
 * One supervisor per script run owns the SIGTERM listener, every child the script spawns and the
 * cancellation signal its HTTP requests share. On SIGTERM it sets exit code 143, aborts the
 * signal, asks each owned child to stop with SIGTERM and sends SIGKILL to the ones still running
 * after `killAfterMs`. The script body keeps ownership of cleanup: each step checks the
 * interruption, and the script's `finally` joins its children, releases its fixtures and calls
 * `release()`.
 */
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';

import type { Subprocess } from 'bun';

export type PipedChild = Subprocess<'ignore' | 'pipe' | Uint8Array, 'pipe', 'pipe'>;

export type StopSignal = 'SIGTERM' | 'SIGKILL';

/** Fetch options, including Bun's `tls` (for a fixture certificate authority). */
export type FetchInit = RequestInit & { tls?: { ca?: string } };

/** Throw the only failure as is, several as one AggregateError, and nothing when there are none. */
export function throwFailures(errors: readonly unknown[], message: string): void {
	if (errors.length === 1) {
		throw errors[0];
	}

	if (errors.length > 1) {
		throw new AggregateError(errors, message);
	}
}

/** Read a stream to its end, passing each decoded chunk to `append`. */
export async function captureStream(
	stream: ReadableStream<Uint8Array>,
	append: (value: string) => void,
): Promise<void> {
	const reader = stream.getReader(),
		decoder = new TextDecoder();

	try {
		for (;;) {
			const { done, value } = await reader.read();

			if (done) {
				break;
			}

			append(decoder.decode(value, { stream: true }));
		}

		append(decoder.decode());
	} finally {
		reader.releaseLock();
	}
}

/**
 * A loopback port that was free a moment ago. The probe listener is always stopped; a failure to
 * open or to stop it is reported. Another process can take the port before the caller binds it.
 */
export async function availablePort(message = 'Port probe and cleanup failed.'): Promise<number> {
	const errors: unknown[] = [];

	let probe: ReturnType<typeof Bun.serve> | undefined, port: number | undefined;

	try {
		probe = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response(null) });
		port = probe.port;
		assert.ok(port);
	} catch (error) {
		errors.push(error);
	}
	try {
		await probe?.stop(true);
	} catch (error) {
		errors.push(error);
	}
	throwFailures(errors, message);
	assert.ok(port);

	return port;
}

/** Live (not zombie) members of a Linux process group, read from `/proc`. */
export async function processGroupMembers(group: number): Promise<number[]> {
	const members: number[] = [];

	for (const entry of await readdir('/proc')) {
		if (!/^\d+$/.test(entry)) {
			continue;
		}

		let stat: string;

		try {
			stat = await readFile(`/proc/${entry}/stat`, 'utf8');
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
				continue;
			}

			throw error;
		}
		const fields = stat
			.slice(stat.lastIndexOf(')') + 1)
			.trim()
			.split(/\s+/);

		if (Number(fields[2]) === group && fields[0] !== 'Z' && fields[0] !== 'X') {
			members.push(Number(entry));
		}
	}

	return members;
}

/** A process the supervisor signals on SIGTERM. */
export interface OwnedProcess {
	signal(signal: StopSignal): void;
}

/** A long-running child whose output is kept (the last `tail` characters) while it runs. */
export interface ObservedChild {
	readonly child: PipedChild;
	/** Settles once the exit and both streams have settled; it never rejects. */
	observation: Promise<PromiseSettledResult<unknown>[]>;
	terminal?: PromiseSettledResult<number>;
	output: string;
	error: string;
	/** Set when a SIGTERM was sent while the child was still running. */
	stopRequested: boolean;
}

export interface ObserveOptions {
	/** Characters of stdout and of stderr to keep. Defaults to 32768. */
	tail?: number;
	/** Every decoded stdout chunk, in order. */
	onStdout?: (chunk: string) => void;
	/**
	 * How SIGTERM and SIGKILL reach the child (for example its real worker PID or its process
	 * group). Defaults to signalling the child itself while it has not exited.
	 */
	signal?: (signal: StopSignal) => void;
}

export interface StopOutcome {
	/** Failures to signal the child and rejected exit or stream observations. */
	errors: unknown[];
	terminal?: PromiseSettledResult<number>;
	/** SIGKILL was needed because the child had not been joined `graceMs` after SIGTERM. */
	forced: boolean;
	/** The stop was requested before the child exited on its own. */
	requested: boolean;
}

export interface RunOptions {
	cwd: string;
	env: Record<string, string | undefined>;
	/** Written to stdin; stdin is ignored without it. */
	input?: string;
	/** Milliseconds before Bun sends SIGKILL. Defaults to 60000. */
	timeout?: number;
	/** Exit code to require. Without it, any exit code is returned. */
	expectCode?: number;
	/** Assertion message for an unexpected exit code. Defaults to the combined output. */
	exitMessage?: (output: string) => string;
	/** Message of the AggregateError when several failures are reported together. */
	failure: string;
}

export interface ChildResult {
	code: number;
	stdout: string;
	stderr: string;
	/** stdout followed by stderr. */
	output: string;
}

/** The parts of `process` the supervisor uses, replaceable in tests. */
export interface SupervisorHost {
	once(event: 'SIGTERM', listener: () => void): unknown;
	removeListener(event: 'SIGTERM', listener: () => void): unknown;
	exitCode?: number | string | null;
}

export interface ChildSupervisorOptions {
	/** Message of the error every interrupted step throws. */
	interruption: string;
	/** The script's failure list: signalling failures during SIGTERM handling are added here. */
	failures: unknown[];
	/** Milliseconds between the SIGTERM and the SIGKILL sent to owned children. Defaults to 10000. */
	killAfterMs?: number;
	/** Runs once on SIGTERM, after the signal aborts and before children are signalled. */
	onTerminate?: () => void;
	host?: SupervisorHost;
}

export interface ChildSupervisor {
	/** Aborted with `interruption` on SIGTERM. */
	readonly signal: AbortSignal;
	readonly interruption: Error;
	readonly interrupted: boolean;
	/** Short children whose exit was not confirmed. They stay owned and are signalled on SIGTERM. */
	readonly retained: ReadonlySet<PipedChild>;
	/** Throw `interruption` once SIGTERM has arrived. */
	check(): void;
	/** `fetch` bound to the interruption and, without a caller signal, a 10 second timeout. */
	fetch(input: string | URL | Request, init?: FetchInit): Promise<Response>;
	/** Signal `owned` on SIGTERM until the returned function is called. */
	own(owned: OwnedProcess): () => void;
	/** Spawn a short child, wait for its exit and both streams, and report every failure. */
	run(argv: readonly string[], options: RunOptions): Promise<ChildResult>;
	/** Own a long-running child and start reading its output. */
	observe(child: PipedChild, options?: ObserveOptions): ObservedChild;
	/** SIGTERM an observed child, SIGKILL it after `graceMs`, and join it. */
	stop(owner: ObservedChild, graceMs?: number): Promise<StopOutcome>;
	/**
	 * Remove the SIGTERM listener and the pending SIGKILL, and add `interruption` to the failures
	 * when SIGTERM arrived and no step reported it. Call it last in the script's `finally`.
	 */
	release(): void;
}

function hasExited(owner: ObservedChild): boolean {
	return owner.terminal?.status === 'fulfilled' || owner.child.exitCode !== null;
}

export function createChildSupervisor(options: ChildSupervisorOptions): ChildSupervisor {
	const host: SupervisorHost = options.host ?? process;

	const killAfterMs = options.killAfterMs ?? 10000;

	const { failures } = options;

	const interruption = new Error(options.interruption);

	const cancellation = new AbortController();

	const owned = new Set<OwnedProcess>();

	const retained = new Set<PipedChild>();

	const signalEach = (signal: StopSignal) => {
		for (const process of owned) {
			try {
				process.signal(signal);
			} catch (error) {
				failures.push(error);
			}
		}
	};

	let killTimer: ReturnType<typeof setTimeout> | undefined;

	const clearKillTimer = () => {
		if (killTimer) {
			clearTimeout(killTimer);
		}

		killTimer = undefined;
	};

	const terminate = () => {
		host.exitCode = 143;
		cancellation.abort(interruption);
		try {
			options.onTerminate?.();
		} catch (error) {
			failures.push(error);
		}
		signalEach('SIGTERM');

		if (owned.size) {
			killTimer ??= setTimeout(() => signalEach('SIGKILL'), killAfterMs);
		}
	};

	host.once('SIGTERM', terminate);

	const check = () => {
		if (cancellation.signal.aborted) {
			throw interruption;
		}
	};

	const own = (process: OwnedProcess) => {
		owned.add(process);

		return () => {
			owned.delete(process);

			if (!owned.size) {
				clearKillTimer();
			}
		};
	};

	const childProcess = (child: PipedChild): OwnedProcess => ({
		signal(signal) {
			if (child.exitCode === null) {
				child.kill(signal);
			}
		},
	});

	async function run(argv: readonly string[], run: RunOptions): Promise<ChildResult> {
		check();
		const child: PipedChild = Bun.spawn([...argv], {
			cwd: run.cwd,
			env: run.env,
			stdin: run.input === undefined ? 'ignore' : new TextEncoder().encode(run.input),
			stdout: 'pipe',
			stderr: 'pipe',
			timeout: run.timeout ?? 60000,
			killSignal: 'SIGKILL',
		});

		const disown = own(childProcess(child));

		let confirmed = false;

		try {
			const results = await Promise.allSettled([
				child.exited,
				new Response(child.stdout).text(),
				new Response(child.stderr).text(),
			] as const);

			const errors = results.flatMap((result) =>
				result.status === 'rejected' ? [result.reason] : [],
			);

			const [terminal, out, err] = results;

			const stdout = out.status === 'fulfilled' ? out.value : '',
				stderr = err.status === 'fulfilled' ? err.value : '',
				output = stdout + stderr;

			confirmed = terminal.status === 'fulfilled';

			if (terminal.status === 'fulfilled' && run.expectCode !== undefined) {
				try {
					assert.equal(terminal.value, run.expectCode, run.exitMessage?.(output) ?? output);
				} catch (error) {
					errors.push(error);
				}
			}

			if (!confirmed) {
				retained.add(child);
				try {
					child.kill('SIGTERM');
				} catch (error) {
					errors.push(error);
				}
				errors.push(new Error(`Unconfirmed child PID ${child.pid}; it stays owned.`));
			}

			if (cancellation.signal.aborted) {
				errors.push(interruption);
			}

			throwFailures(errors, run.failure);
			const code = terminal.status === 'fulfilled' ? terminal.value : undefined;

			// An unconfirmed exit always reports a failure above.
			assert.ok(code !== undefined);

			return { code, stdout, stderr, output };
		} finally {
			if (confirmed) {
				disown();
			}
		}
	}

	const observed = new Map<ObservedChild, { process: OwnedProcess; disown: () => void }>();

	function observe(child: PipedChild, observeOptions: ObserveOptions = {}): ObservedChild {
		const tail = observeOptions.tail ?? 32768;

		const owner: ObservedChild = {
			child,
			observation: Promise.resolve([]),
			output: '',
			error: '',
			stopRequested: false,
		};

		const exited = child.exited.then(
			(code) => {
				owner.terminal = { status: 'fulfilled', value: code };

				return code;
			},
			(reason: unknown) => {
				owner.terminal = { status: 'rejected', reason };
				throw reason;
			},
		);

		owner.observation = Promise.allSettled([
			exited,
			captureStream(child.stdout, (value) => {
				owner.output = (owner.output + value).slice(-tail);
				observeOptions.onStdout?.(value);
			}),
			captureStream(child.stderr, (value) => {
				owner.error = (owner.error + value).slice(-tail);
			}),
		]);
		const deliver =
			observeOptions.signal ??
			((value: StopSignal) => {
				if (!hasExited(owner)) {
					child.kill(value);
				}
			});

		const process: OwnedProcess = {
			signal(value) {
				if (value === 'SIGTERM' && !hasExited(owner)) {
					owner.stopRequested = true;
				}

				deliver(value);
			},
		};

		observed.set(owner, { process, disown: own(process) });

		return owner;
	}

	async function stop(owner: ObservedChild, graceMs = 10000): Promise<StopOutcome> {
		const errors: unknown[] = [];

		const requested = owner.stopRequested || !hasExited(owner);

		const registration = observed.get(owner);

		assert.ok(registration, 'Stop only a child this supervisor observes.');
		const signal = (value: StopSignal) => registration.process.signal(value);

		let forced = false,
			joined = false;

		try {
			signal('SIGTERM');
		} catch (error) {
			errors.push(error);
		}
		const timer = setTimeout(() => {
			if (joined) {
				return;
			}

			forced = true;
			try {
				signal('SIGKILL');
			} catch (error) {
				errors.push(error);
			}
		}, graceMs);

		try {
			const results = await owner.observation;

			joined = true;
			for (const result of results) {
				if (result.status === 'rejected') {
					errors.push(result.reason);
				}
			}
		} finally {
			clearTimeout(timer);
		}

		if (owner.terminal?.status === 'fulfilled') {
			registration.disown();
			observed.delete(owner);
		}

		return { errors, terminal: owner.terminal, forced, requested };
	}

	return {
		signal: cancellation.signal,
		interruption,
		get interrupted() {
			return cancellation.signal.aborted;
		},
		retained,
		check,
		fetch(input, init = {}) {
			check();

			return fetch(input, {
				...init,
				signal: AbortSignal.any([cancellation.signal, init.signal ?? AbortSignal.timeout(10000)]),
			});
		},
		own,
		run,
		observe,
		stop,
		release() {
			clearKillTimer();
			host.removeListener('SIGTERM', terminate);

			if (
				cancellation.signal.aborted &&
				!failures.some((error) => Object.is(error, interruption))
			) {
				failures.push(interruption);
			}
		},
	};
}
