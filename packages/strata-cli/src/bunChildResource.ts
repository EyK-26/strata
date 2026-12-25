import {
	createShutdownSignalPolicy,
	resolveShutdownTimeoutMs,
	resolveSupervisorPid,
	shutdownTimeoutWithMargin,
} from '@getstrata/core/lifecycle/gracefulShutdown';
import {
	type Application,
	type CompletionResult,
	createApplication,
	type ProviderScope,
	type StopResult,
} from '@getstrata/core/runtime/application';

import type { StrataAppConfig } from './types.ts';

/** The message `serveApplication` sends to a supervising process once it listens. */
const SERVER_READY = 'strata:ready';

type ParentSignal = 'SIGINT' | 'SIGTERM';

type ChildSignal = ParentSignal | 'SIGKILL';

interface NativeChild {
	readonly exited: Promise<number>;
	readonly exitCode: number | null;
	kill(signal: ChildSignal): void;
}

interface NativeSpawnOptions {
	readonly cwd: string;
	readonly env: Readonly<Record<string, string | undefined>>;
	readonly stdin: 'inherit';
	readonly stdout: 'inherit';
	readonly stderr: 'inherit';
	/** Present when the host waits for the server's ready message. */
	readonly ipc?: (message: unknown) => void;
}

type NativeSpawn = (argv: readonly string[], options: NativeSpawnOptions) => NativeChild;

interface SignalHost {
	on(signal: ParentSignal, callback: () => void): void;
	off(signal: ParentSignal, callback: () => void): void;
}

/** Private native boundary for deterministic adapter tests; not a public CLI option. */
interface NativeHost {
	readonly spawn?: NativeSpawn;
	readonly signals?: SignalHost;
	/** Called each time the child reports that its server is listening. */
	readonly ready?: () => void;
	readonly shutdownTimeoutMs?: number;
	/** Settings of the child over this process's environment. */
	readonly env?: Readonly<Record<string, string>>;
	readonly exit?: (code: number) => void;
	/** The clock that tells a repeated delivery of the first signal from a second one. */
	readonly now?: () => number;
	/**
	 * The process whose loss stops the child gracefully, and how this process reads its parent.
	 * Defaults to {@link resolveSupervisorPid} over this process's environment and parent.
	 */
	readonly supervision?: {
		readonly supervisorPid: number | undefined;
		readonly parentPid: () => number;
		/** Starts the poll; returns the function that stops it. */
		readonly every: (poll: () => void) => () => void;
	};
}

/** How often a supervisor checks that the package runner that started it is still its parent. */
const PARENT_POLL_MS = 250;

function defaultSupervision(): NonNullable<NativeHost['supervision']> {
	return {
		supervisorPid: resolveSupervisorPid(process.env, process.ppid),
		parentPid: () => process.ppid,
		every: (poll) => {
			const timer = setInterval(poll, PARENT_POLL_MS);

			timer.unref();

			return () => clearInterval(timer);
		},
	};
}

interface BunChildSupervisor {
	readonly application: Application;
	/** Starts once; all calls share this operation's result promise. */
	run(): Promise<number>;
}

interface PrimaryFailure {
	/** A wrapper records presence even when the original thrown value is undefined. */
	readonly error: unknown;
}

class ChildSupervisorError extends Error {
	/** Original delivery and owned-listener teardown faults, separate from owner diagnostics. */
	readonly relayErrors: readonly unknown[];

	constructor(
		readonly childExitCode: number | null,
		readonly primary: PrimaryFailure | undefined,
		relayErrors: readonly unknown[],
		readonly stop: StopResult,
		readonly completion: Promise<CompletionResult>,
	) {
		const cause = primary
			? primary.error
			: relayErrors.length > 0
				? relayErrors[0]
				: stop.snapshot.errors[0]?.error;

		super('Child supervision failed.', { cause });
		this.name = 'ChildSupervisorError';
		this.relayErrors = Object.freeze([...relayErrors]);
	}
}

type Relay = { signal: ParentSignal; callback: () => void };

function bunExecutable(): string {
	return process.execPath.includes('bun') ? process.execPath : 'bun';
}

function isServerReady(message: unknown): boolean {
	return (
		typeof message === 'object' &&
		message !== null &&
		'type' in message &&
		message.type === SERVER_READY
	);
}

/** Keep the original rejection observable without changing its value or result. */
function observe<T>(promise: Promise<T>): Promise<T> {
	void promise.catch(() => {});

	return promise;
}

/**
 * Private CLI composition: construction has no native effects. run starts ownership.
 * Child-only first-signal startup cancellation still waits for the already owned child;
 * clean supervision returns its actual code. Genuine startup/work failures stay distinct.
 */
function createBunChildSupervisor(
	app: Pick<StrataAppConfig, 'root'>,
	bunArgs: readonly string[],
	host: NativeHost = {},
): BunChildSupervisor {
	const argv = Object.freeze([bunExecutable(), ...bunArgs]);

	const options: NativeSpawnOptions = Object.freeze({
		cwd: app.root,
		// The child stops gracefully when its parent is no longer this process.
		env: Object.freeze({
			...process.env,
			...host.env,
			STRATA_SUPERVISOR_PID: String(process.pid),
		}),
		stdin: 'inherit',
		stdout: 'inherit',
		stderr: 'inherit',
		...(host.ready
			? {
					ipc: (message: unknown) => {
						if (isServerReady(message)) {
							host.ready?.();
						}
					},
				}
			: {}),
	});

	const spawn: NativeSpawn = host.spawn ?? ((args, config) => Bun.spawn([...args], config));

	const signals: SignalHost = host.signals ?? {
		on: (signal, callback) => {
			process.on(signal, callback);
		},
		off: (signal, callback) => {
			process.off(signal, callback);
		},
	};

	const exit = host.exit ?? ((code: number) => process.exit(code));

	const relayErrors: unknown[] = [];

	let child: NativeChild | undefined;

	let exited: Promise<number> | undefined;

	let childExitCode: number | null = null;

	let startupSignal: AbortSignal | undefined;

	let firstSignal: ParentSignal | undefined;

	const classifySignal = createShutdownSignalPolicy(host.now);

	let forced = false;

	let running: Promise<number> | undefined;

	let startupPrimary: PrimaryFailure | undefined;

	const waitForExit = (owned: NativeChild): Promise<number> => {
		// Reserve the observation before a native getter/thenable or reentrant callback runs.
		exited ??= observe(
			Promise.resolve()
				.then(() => owned.exited)
				.then((code) => {
					childExitCode = code;

					return code;
				}),
		);

		return exited;
	};

	const removeRelays = (relays: readonly Relay[]): unknown[] => {
		const errors: unknown[] = [];

		for (const relay of [...relays].reverse()) {
			try {
				signals.off(relay.signal, relay.callback);
			} catch (error) {
				errors.push(error);
				relayErrors.push(error);
			}
		}

		return errors;
	};

	const setup = async (scope: ProviderScope): Promise<void> => {
		startupSignal = scope.signal;
		const owned = await scope.acquire<NativeChild>({
			name: 'cli.child',
			open: () => {
				try {
					child = spawn(argv, options);

					return { ok: true, value: child };
				} catch (error) {
					startupPrimary = Object.freeze({ error });
					throw error;
				}
			},
			stop: async (resource, context) => {
				// Native status can settle before its promise observer. Drain still requires exited.
				if (childExitCode !== null || resource.exitCode !== null) {
					return;
				}

				try {
					resource.kill(context.reason === 'SIGINT' ? 'SIGINT' : 'SIGTERM');
				} catch (error) {
					// Failed delivery is a transport fault. Only actual exit can acknowledge stop.
					relayErrors.push(error);
					await waitForExit(resource);
				}
			},
			drain: async (resource) => {
				await waitForExit(resource);
			},
			close: async (resource) => {
				await waitForExit(resource);
			},
		});

		waitForExit(owned);
		await scope.acquire<readonly Relay[]>({
			name: 'cli.child.signals',
			open: () => {
				const relays: Relay[] = [];

				try {
					for (const signal of ['SIGINT', 'SIGTERM'] as const) {
						const callback = () => {
							const decision = classifySignal();

							if (decision === 'repeat') {
								return;
							}

							if (decision === 'force') {
								if (!forced) {
									forced = true;
									try {
										if (childExitCode === null && child?.exitCode === null) {
											child.kill('SIGKILL');
										}
									} catch (error) {
										relayErrors.push(error);
									} finally {
										exit(1);
									}
								}

								return;
							}

							firstSignal = signal;
							void application.stop({ reason: signal });
						};

						// on() may install and then throw. Its exact remover already exists.
						relays.push({ signal, callback });
						signals.on(signal, callback);
					}

					return { ok: true, value: relays };
				} catch (error) {
					startupPrimary = Object.freeze({ error });
					const cleanupErrors = removeRelays(relays);

					return {
						ok: false,
						error,
						disposition: cleanupErrors.length === 0 ? 'cleaned' : 'unknown',
						cleanupErrors,
					};
				}
			},
			close: (relays) => {
				const errors = removeRelays(relays);

				if (errors.length > 0) {
					throw new AggregateError(errors, 'Child signal cleanup failed.');
				}
			},
		});

		// A package runner (`bun run start`) killed outright cannot relay a signal. Its loss
		// stops the child through the same graceful path as SIGTERM.
		const { supervisorPid, parentPid, every } = host.supervision ?? defaultSupervision();

		if (supervisorPid !== undefined) {
			await scope.acquire<() => void>({
				name: 'cli.child.supervision',
				open: () => {
					const stop = every(() => {
						if (parentPid() !== supervisorPid) {
							stop();
							void application.stop({ reason: 'SUPERVISOR_EXIT' });
						}
					});

					return { ok: true, value: stop };
				},
				close: (stop) => {
					stop();
				},
			});
		}
	};

	const application = createApplication({
		providers: [{ name: 'cli.child-supervisor', setup }],
		// The native child has its own signal coordinator around its application owner.
		shutdownTimeoutMs:
			host.shutdownTimeoutMs ??
			shutdownTimeoutWithMargin(shutdownTimeoutWithMargin(resolveShutdownTimeoutMs(options.env))),
	});

	const execute = async (): Promise<number> => {
		let primary: PrimaryFailure | undefined;

		try {
			await application.start();
			const owned = child;

			if (owned) {
				// A signal can close admission just after start settles. Observe owned work;
				// do not try to admit a new command into an already stopping application.
				if (application.state.phase === 'ready') {
					await application.run(() => waitForExit(owned));
				} else {
					await waitForExit(owned);
				}
			}
		} catch (error) {
			const signalOnlyCancellation =
				firstSignal !== undefined &&
				startupSignal?.aborted === true &&
				application.state.boot === 'cancelled' &&
				error === startupSignal.reason;

			if (!signalOnlyCancellation) {
				primary = startupPrimary ?? Object.freeze({ error });
			}
		}

		if (child && childExitCode === null) {
			// Startup may have been cancelled after acquiring a child, before app.run could
			// be admitted. Its already-journaled native lifetime still must be observed.
			try {
				await waitForExit(child);
			} catch (error) {
				primary ??= Object.freeze({ error });
			}
		}

		const stop = await application.stop({ reason: 'CHILD_FINISHED' });

		if (
			primary === undefined &&
			relayErrors.length === 0 &&
			stop.successful &&
			childExitCode !== null
		) {
			return childExitCode;
		}

		if (primary !== undefined && relayErrors.length === 0 && stop.successful) {
			throw primary.error;
		}

		throw new ChildSupervisorError(
			childExitCode,
			primary,
			relayErrors,
			stop,
			application.completion,
		);
	};

	return Object.freeze({
		application,
		run(): Promise<number> {
			running ??= observe(Promise.resolve().then(execute));

			return running;
		},
	});
}

export type {
	BunChildSupervisor,
	ChildSignal,
	NativeChild,
	NativeHost,
	NativeSpawn,
	NativeSpawnOptions,
	ParentSignal,
	PrimaryFailure,
	SignalHost,
};
export { bunExecutable, ChildSupervisorError, createBunChildSupervisor, defaultSupervision };
