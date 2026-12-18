import type { Application } from '@getstrata/core/contracts/application';
import type { OutboxWorkerTransport } from '@getstrata/core/events/outbox';
import {
	installGracefulShutdownSignals,
	LifecycleCoordinator,
} from '@getstrata/core/lifecycle/gracefulShutdown';

interface OutboxWorkerApplication {
	readonly application: Application;
	readonly config?: { readonly shutdownTimeoutMs: number };
	readonly outboxWorker: OutboxWorkerTransport;
}

type OutboxWorkerBoot = () => OutboxWorkerApplication | Promise<OutboxWorkerApplication>;

interface OutboxWorkerOptions {
	readonly boot: OutboxWorkerBoot;
	readonly lifecycle?: LifecycleCoordinator;
	readonly timeoutMs?: number;
	/**
	 * The process whose loss, even by SIGKILL, stops the command gracefully, as on SIGTERM:
	 * normally the package runner that started it (`resolveSupervisorPid`).
	 */
	readonly supervisorPid?: number;
}

/** The shutdown reason when the command itself finishes, after boot, a run or a failure. */
const FINISHED = 'OUTBOX_FINISHED';

async function runOutboxWorkerCommand(options: OutboxWorkerOptions): Promise<void> {
	if (
		typeof options.boot !== 'function' ||
		['listeners', 'outbox', 'close', 'flush', 'drain'].some((key) => Object.hasOwn(options, key))
	) {
		throw new TypeError('Outbox workers require boot() returning an application-owned transport.');
	}

	let application: OutboxWorkerApplication | undefined;

	const lifecycle =
		options.lifecycle ??
		new LifecycleCoordinator({
			timeoutMs: options.timeoutMs,
			ownerTimeoutMs: () => application?.config?.shutdownTimeoutMs,
		});

	if (lifecycle.isShuttingDown) {
		throw new Error('Cannot start an outbox worker during shutdown.');
	}

	let running: Promise<void> | undefined;

	let booting: Promise<void> | undefined;

	let stopping = false;

	const name = `outbox:${crypto.randomUUID()}`;

	// A signal's shutdown decides the exit status alone, so a boot failure fails it in every
	// ordering. When the command finishes, it reports that failure itself, once.
	lifecycle.register(
		`${name}:boot`,
		async () => {
			stopping = true;
			await booting;
		},
		'stop',
		{ logFailure: (reason) => reason !== FINISHED },
	);
	lifecycle.register(
		`${name}:stop`,
		async () => {
			stopping = true;
			await booting?.catch(() => {});

			if (!application) {
				return;
			}

			const result = await application.application.stop({ reason: 'OUTBOX_SHUTDOWN' });

			if (!result.successful) {
				const failures = result.snapshot.errors.map((entry) => entry.error);

				throw new AggregateError(
					failures.length
						? failures
						: [new Error('Outbox application shutdown was not confirmed clean.')],
					'Outbox application shutdown failed.',
				);
			}
		},
		'stop',
	);
	lifecycle.register(
		`${name}:drain`,
		async () => {
			await booting?.catch(() => {});
			await running?.catch(() => {});

			if (running) {
				console.log('[outbox:work] Polling stopped.');
			}
		},
		'drain',
	);
	const uninstall = installGracefulShutdownSignals(undefined, lifecycle, {
		supervisorPid: options.supervisorPid,
	});

	let failure: { error: unknown } | undefined;

	try {
		booting = (async () => {
			application = await options.boot();
		})();
		await booting;

		if (!application?.application || typeof application.application.stop !== 'function') {
			throw new TypeError('Outbox boot must return its application.');
		}

		if (!application.outboxWorker || typeof application.outboxWorker.start !== 'function') {
			throw new TypeError('Outbox boot must return its application-owned outboxWorker.');
		}

		if (!stopping && !lifecycle.isShuttingDown) {
			console.log(
				'[outbox:work] Starting SQL outbox polling; idle until deliveries are available.',
			);
			running = application.outboxWorker.start();
			await running;
		}
	} catch (error) {
		failure = { error };
	}
	try {
		const result = await lifecycle.shutdown(FINISHED);

		// A boot failure appears in the result too (the boot step); report it once, as itself.
		const errors = result.errors
			.map((entry) => entry.error)
			.filter((error) => !failure || error !== failure.error);

		if (!result.successful && (errors.length > 0 || result.timedOut || !failure)) {
			throw new AggregateError(
				[...(failure ? [failure.error] : []), ...errors],
				'Outbox startup/runtime or shutdown failed.',
			);
		}

		if (failure) {
			throw failure.error;
		}
	} finally {
		uninstall();
	}
}

export type { OutboxWorkerApplication, OutboxWorkerBoot, OutboxWorkerOptions };
export { runOutboxWorkerCommand };
