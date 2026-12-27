import {
	installGracefulShutdownSignals,
	LifecycleCoordinator,
} from '#core/lifecycle/gracefulShutdown';

import { presentError } from './presentError.ts';

/** What every long-running command takes from the process that starts it. */
interface LongCommandProcess {
	readonly lifecycle?: LifecycleCoordinator;
	readonly timeoutMs?: number;
	/**
	 * The process whose loss, even by SIGKILL, stops the command gracefully, as on SIGTERM:
	 * normally the package runner that started it (`resolveSupervisorPid`).
	 */
	readonly supervisorPid?: number;
}

interface LongCommand extends LongCommandProcess {
	/** The booted application's shutdown budget, undefined until it exists. */
	readonly ownerTimeoutMs?: () => number | undefined;
	/** Boots and works. Once `stopping` aborts it takes nothing new and ends what it has. */
	readonly work: (stopping: AbortSignal) => Promise<void>;
	/** Stops what `work` booted, once it has settled. */
	readonly close: () => void | Promise<void>;
}

/** The application's `stop()`, failing with its errors when it did not end cleanly. */
async function stopApplication(application: {
	stop(): Promise<{
		readonly successful: boolean;
		readonly snapshot: { readonly errors: readonly { readonly error: unknown }[] };
	}>;
}): Promise<void> {
	const result = await application.stop();

	if (!result.successful) {
		throw new AggregateError(
			result.snapshot.errors.map((entry) => entry.error),
			'Application shutdown did not complete cleanly.',
		);
	}
}

/**
 * Runs `work` until it ends or a signal arrives. A signal stops the taking of new work; the work
 * in hand ends, and only then does `close` run, all within the shutdown timeout. A failure of
 * `work` fails the command however the shutdown started.
 */
async function runLongCommand(name: string, command: LongCommand): Promise<void> {
	const lifecycle =
		command.lifecycle ??
		new LifecycleCoordinator({
			timeoutMs: command.timeoutMs,
			ownerTimeoutMs: command.ownerTimeoutMs,
		});

	if (lifecycle.isShuttingDown) {
		throw new Error(`Cannot start ${name} during shutdown.`);
	}

	const stopping = new AbortController();

	const stopRequested = new Promise<void>((resolve) => {
		stopping.signal.addEventListener('abort', () => resolve(), { once: true });
	});

	const finished = `${name} finished`;

	const step = `${name}:${crypto.randomUUID()}`;

	let settled: Promise<void> | undefined;

	let failure: { error: unknown } | undefined;

	lifecycle.register(`${step}:stop`, () => stopping.abort(), 'stop');
	lifecycle.register(`${step}:drain`, () => settled, 'drain');
	// Before closing, which may use up what is left of the timeout.
	lifecycle.register(
		`${step}:work`,
		({ reason }) => {
			if (!failure) {
				return;
			}

			// A signal ends the process with this shutdown, before the caller could print.
			if (reason !== finished) {
				console.error(presentError(failure.error, { command: name, env: process.env }));
			}

			throw failure.error;
		},
		'close',
		{ logFailure: () => false },
	);
	lifecycle.register(`${step}:close`, () => command.close(), 'close');

	const uninstall = installGracefulShutdownSignals(undefined, lifecycle, {
		supervisorPid: command.supervisorPid,
	});

	try {
		settled = command.work(stopping.signal).catch((error: unknown) => {
			failure = { error };
		});
		await Promise.race([settled, stopRequested]);

		const result = await lifecycle.shutdown(finished);

		const errors = result.errors.map((entry) => entry.error);

		// The work failure first, also when the shutdown ended before reaching its step.
		if (failure) {
			const { error } = failure;

			errors.splice(0, errors.length, error, ...errors.filter((other) => other !== error));
		}

		if (errors.length === 1) {
			throw errors[0];
		}

		if (errors.length) {
			throw new AggregateError(errors, `${name} did not finish cleanly.`);
		}
	} finally {
		uninstall();
	}
}

export type { LongCommandProcess };
export { runLongCommand, stopApplication };
