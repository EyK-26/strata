import { defineEnvSchema, resolveEnv } from '../config/envSchema';
import { failureDiagnostics } from '../logging/transportErrorCodes';

type ShutdownPhase = 'stop' | 'drain' | 'flush' | 'close' | 'force';

type ShutdownContext = { signal: AbortSignal; reason: string };

type ShutdownHandler = (context: ShutdownContext) => void | Promise<void>;

type ShutdownFailure = { name: string; phase: ShutdownPhase; error: unknown };

type ShutdownResult = { successful: boolean; timedOut: boolean; errors: ShutdownFailure[] };

type Registration = {
	name: string;
	phase: ShutdownPhase;
	handler: ShutdownHandler;
	logFailure?: (reason: string) => boolean;
};

type RegistrationOptions = {
	/**
	 * Whether a failure of this handler is also logged for a shutdown with this reason. It is
	 * always in the result. For a failure that the caller of that shutdown reports itself.
	 */
	readonly logFailure?: (reason: string) => boolean;
};

const MAX_TIMER_MS = 2_147_483_647;

const SHUTDOWN_MARGIN_MS = 250;

/** How often a supervised process checks that its supervisor is still its parent. */
const SUPERVISOR_POLL_MS = 250;

/**
 * How long after the signal that started shutdown a repeated signal still counts as the same
 * request. One Ctrl-C reaches every process in the terminal's process group, and `bun run` also
 * forwards it to its child, so the child receives one request two or three times within
 * milliseconds. systemd's control-group stop and GNU `timeout` signal the group in the same way.
 */
const REPEATED_SIGNAL_WINDOW_MS = 1_000;

/** What a shutdown signal asks for: start the graceful shutdown, nothing more, or a forced exit. */
type ShutdownSignalDecision = 'shutdown' | 'repeat' | 'force';

/**
 * Classifies each shutdown signal a process receives. The first starts a graceful shutdown. A
 * signal within {@link REPEATED_SIGNAL_WINDOW_MS} of it is the same request delivered again and
 * changes nothing. A later signal is a deliberate second request and forces the exit.
 */
function createShutdownSignalPolicy(
	now: () => number = () => performance.now(),
): () => ShutdownSignalDecision {
	let firstAt: number | undefined;

	return () => {
		const at = now();

		if (firstAt === undefined) {
			firstAt = at;

			return 'shutdown';
		}

		return at - firstAt < REPEATED_SIGNAL_WINDOW_MS ? 'repeat' : 'force';
	};
}

/** The typed lifecycle variables the framework reads, with the defaults it applies. */
const lifecycleEnvSchema = defineEnvSchema({
	SHUTDOWN_TIMEOUT_MS: { integer: true, minimum: 1, maximum: MAX_TIMER_MS, default: '30000' },
	POST_COMMIT_TIMEOUT_MS: { integer: true, minimum: 1, maximum: MAX_TIMER_MS, default: '30000' },
	/**
	 * Set by `strata start` and `strata dev` to their own process id. A server whose parent is
	 * no longer that process shuts down gracefully, as on SIGTERM.
	 */
	STRATA_SUPERVISOR_PID: { integer: true, minimum: 1, maximum: MAX_TIMER_MS },
});

function resolveShutdownTimeoutMs(
	environment: Readonly<Record<string, string | undefined>>,
): number {
	return resolveEnv({ SHUTDOWN_TIMEOUT_MS: lifecycleEnvSchema.SHUTDOWN_TIMEOUT_MS }, environment)
		.SHUTDOWN_TIMEOUT_MS;
}

/**
 * The process whose loss stops a long-running command gracefully: `STRATA_SUPERVISOR_PID` when
 * it is set, otherwise the parent that started the command when that parent is a package runner.
 * `bun run <script>` and `bun <bin>` set `npm_command` and stay the command's parent; killed
 * outright, even by SIGKILL, a runner cannot forward a signal, so the command watches for its
 * parent to change instead. Anything else (a shell, init, a container entrypoint) gives
 * undefined: such a command runs until it is signalled, as with `nohup`.
 */
function resolveSupervisorPid(
	environment: Readonly<Record<string, string | undefined>>,
	parentPid: number,
): number | undefined {
	const { STRATA_SUPERVISOR_PID } = resolveEnv(
		{ STRATA_SUPERVISOR_PID: lifecycleEnvSchema.STRATA_SUPERVISOR_PID },
		environment,
	);

	if (STRATA_SUPERVISOR_PID !== undefined) {
		return STRATA_SUPERVISOR_PID;
	}

	return environment.npm_command && Number.isSafeInteger(parentPid) && parentPid > 1
		? parentPid
		: undefined;
}

function validatedTimeout(timeoutMs: number): number {
	if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > MAX_TIMER_MS) {
		throw new RangeError('Shutdown timeout must be an integer between 1 and 2147483647.');
	}

	return timeoutMs;
}

/** Headroom for parents whose own application deadline must fit one native timer. */
function shutdownTimeoutWithMargin(timeoutMs: number): number {
	return Math.min(validatedTimeout(timeoutMs) + SHUTDOWN_MARGIN_MS, MAX_TIMER_MS);
}

class LifecycleCoordinator {
	private readonly handlers = new Map<string, Registration>();
	private running?: Promise<ShutdownResult>;
	private readonly timeoutMs: number;
	private readonly ownerTimeoutMs?: number | (() => number | undefined);

	constructor(
		options: {
			timeoutMs?: number;
			/** A child owner's budget. Worker boot may publish it after installing signals. */
			ownerTimeoutMs?: number | (() => number | undefined);
		} = {},
	) {
		this.ownerTimeoutMs = options.ownerTimeoutMs;
		// During worker startup the owner may not be published yet. Use a configured
		// fallback or the schema default until then. Only unowned coordinators read the process.
		this.timeoutMs = validatedTimeout(
			options.timeoutMs ??
				(typeof options.ownerTimeoutMs === 'number'
					? options.ownerTimeoutMs
					: resolveShutdownTimeoutMs(options.ownerTimeoutMs ? {} : process.env)),
		);
	}

	get isShuttingDown(): boolean {
		return this.running !== undefined;
	}

	register(
		name: string,
		handler: ShutdownHandler,
		phase: ShutdownPhase = 'close',
		options: RegistrationOptions = {},
	): () => void {
		if (this.isShuttingDown) {
			throw new Error('Cannot register resources during shutdown.');
		}

		if (!['stop', 'drain', 'flush', 'close', 'force'].includes(phase)) {
			throw new TypeError('Unknown shutdown phase.');
		}

		const registration: Registration = { name, handler, phase, logFailure: options.logFailure };

		this.handlers.set(name, registration);

		return () => {
			if (this.handlers.get(name) === registration) {
				this.handlers.delete(name);
			}
		};
	}

	shutdown(reason = 'MANUAL'): Promise<ShutdownResult> {
		if (this.running) {
			return this.running;
		}

		// Defer execution until running is assigned, including reentrant callbacks.
		this.running = Promise.resolve().then(() => this.execute(reason));

		return this.running;
	}

	private async execute(reason: string): Promise<ShutdownResult> {
		const registrations = [...this.handlers.values()];

		const controller = new AbortController();

		const context = { signal: controller.signal, reason };

		const errors: ShutdownFailure[] = [];

		let timedOut = false;

		let forced = false;

		const record = (entry: Registration, error: unknown) => {
			errors.push({ name: entry.name, phase: entry.phase, error });

			if (entry.logFailure?.(reason) ?? true) {
				console.error(
					JSON.stringify({
						level: 'error',
						message: 'Shutdown operation failed.',
						reason,
						phase: entry.phase,
						resource: entry.name,
						...failureDiagnostics(error),
					}),
				);
			}
		};

		const force = () => {
			if (forced) {
				return;
			}

			forced = true;
			for (const entry of registrations.filter((entry) => entry.phase === 'force')) {
				try {
					void Promise.resolve(entry.handler(context)).catch((error) => record(entry, error));
				} catch (error) {
					record(entry, error);
				}
			}
		};

		let timer: ReturnType<typeof setTimeout> | undefined;

		const ownerTimeoutMs =
			typeof this.ownerTimeoutMs === 'function' ? this.ownerTimeoutMs() : this.ownerTimeoutMs;

		const timeoutMs =
			validatedTimeout(ownerTimeoutMs ?? this.timeoutMs) +
			(this.ownerTimeoutMs === undefined ? 0 : SHUTDOWN_MARGIN_MS);

		const deadline = new Promise<void>((resolve) => {
			const expire = () => {
				timedOut = true;
				const error = new Error(`Shutdown deadline exceeded after ${timeoutMs}ms.`);

				errors.push({ name: 'deadline', phase: 'force', error });
				controller.abort(error);
				force();
				resolve();
			};

			if (timeoutMs > MAX_TIMER_MS) {
				timer = setTimeout(() => {
					timer = setTimeout(expire, timeoutMs - MAX_TIMER_MS);
				}, MAX_TIMER_MS);
			} else {
				timer = setTimeout(expire, timeoutMs);
			}
		});

		const sequence = (async () => {
			let unsafeToClose = false;

			for (const phase of ['stop', 'drain', 'flush', 'close'] as const) {
				if (controller.signal.aborted) {
					return;
				}

				if (unsafeToClose && (phase === 'flush' || phase === 'close')) {
					controller.abort(new Error('Admission or drain failed; infrastructure remains open.'));
					force();

					return;
				}

				for (const entry of registrations.filter((entry) => entry.phase === phase)) {
					if (controller.signal.aborted) {
						return;
					}

					try {
						await entry.handler(context);
					} catch (error) {
						record(entry, error);

						if (phase === 'stop' || phase === 'drain') {
							unsafeToClose = true;
						}
					}
				}
			}
		})();

		try {
			await Promise.race([sequence, deadline]);
		} finally {
			clearTimeout(timer);
			this.handlers.clear();
		}

		return { successful: errors.length === 0 && !timedOut, timedOut, errors: [...errors] };
	}
}

const installations = new WeakMap<LifecycleCoordinator, () => void>();

interface GracefulShutdownOptions {
	/**
	 * The process expected to be this process's parent. When the parent changes, because that
	 * process died, even by SIGKILL, shutdown runs as on a signal with the reason
	 * `SUPERVISOR_EXIT`. The coordinator's deadline bounds it; the process then exits.
	 */
	readonly supervisorPid?: number;
	/**
	 * The clock, in milliseconds, that tells a repeated delivery of the first signal from a
	 * deliberate second one. Defaults to `performance.now`; tests pass their own.
	 */
	readonly now?: () => number;
}

function installGracefulShutdownSignals(
	signals: NodeJS.Signals[] = ['SIGINT', 'SIGTERM'],
	lifecycle: LifecycleCoordinator,
	options: GracefulShutdownOptions = {},
): () => void {
	if (typeof lifecycle?.shutdown !== 'function') {
		throw new TypeError('Signal installation requires an explicit lifecycle coordinator.');
	}

	const { supervisorPid } = options;

	if (supervisorPid !== undefined && (!Number.isSafeInteger(supervisorPid) || supervisorPid < 1)) {
		throw new TypeError('Supervisor process id must be a positive integer.');
	}

	const existing = installations.get(lifecycle);

	if (existing) {
		return existing;
	}

	let exiting = false;

	let forced = false;

	const classify = createShutdownSignalPolicy(options.now);

	const handler = (signal: string) => {
		const decision = classify();

		if (decision === 'repeat') {
			return;
		}

		if (decision === 'force') {
			forced = true;
			uninstall();
			process.exit(1);

			return;
		}

		// A shutdown the program started itself is its caller's to report and to end.
		if (lifecycle.isShuttingDown) {
			return;
		}

		exiting = true;
		void lifecycle.shutdown(signal).then(
			(result) => {
				if (!forced) {
					console.log(
						JSON.stringify({
							level: result.successful ? 'info' : 'error',
							message: result.successful ? 'Shutdown completed.' : 'Shutdown incomplete.',
							reason: signal,
							timedOut: result.timedOut,
						}),
					);
					uninstall();
					process.exit(result.successful ? 0 : 1);
				}
			},
			(error) => {
				if (!forced) {
					console.error(
						JSON.stringify({
							level: 'error',
							message: 'Shutdown coordinator failed.',
							reason: signal,
							...failureDiagnostics(error),
						}),
					);
					uninstall();
					process.exit(1);
				}
			},
		);
	};

	const callbacks = signals.map((signal) => {
		const callback = () => handler(signal);

		process.on(signal, callback);

		return () => process.off(signal, callback);
	});

	// A parent that dies cannot send a signal. Its loss starts shutdown, but never forces an
	// exit: a server already draining for a signal keeps draining.
	const supervision =
		supervisorPid === undefined
			? undefined
			: setInterval(() => {
					if (process.ppid === supervisorPid) {
						return;
					}

					clearInterval(supervision);

					if (!exiting) {
						handler('SUPERVISOR_EXIT');
					}
				}, SUPERVISOR_POLL_MS);

	supervision?.unref();

	const uninstall = () => {
		clearInterval(supervision);

		for (const remove of callbacks) {
			remove();
		}

		if (installations.get(lifecycle) === uninstall) {
			installations.delete(lifecycle);
		}
	};

	installations.set(lifecycle, uninstall);

	return uninstall;
}

export type { ShutdownHandler, ShutdownPhase };
export {
	createShutdownSignalPolicy,
	installGracefulShutdownSignals,
	REPEATED_SIGNAL_WINDOW_MS,
	LifecycleCoordinator,
	lifecycleEnvSchema,
	resolveShutdownTimeoutMs,
	resolveSupervisorPid,
	shutdownTimeoutWithMargin,
};
