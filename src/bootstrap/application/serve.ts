import type { BootstrappedApp, HttpBootstrappedApp } from '../application';

/** The message of a boot failure, with the messages an AggregateError collects. */
function bootFailureMessage(error: unknown): string {
	const text = (value: unknown) => {
		try {
			return Error.isError(value) ? value.message : String(value);
		} catch {
			return 'Unprintable boot failure.';
		}
	};

	const inner = error instanceof AggregateError ? error.errors : [];

	return [text(error), ...inner.map((entry: unknown) => `  - ${text(entry)}`)].join('\n');
}

interface ServeApplicationOptions {
	/**
	 * For the process entrypoint: when boot fails, print its message, without a stack, and
	 * exit with status 1 instead of rejecting.
	 */
	readonly exitOnFailure?: boolean;
	/** Where an `exitOnFailure` boot failure goes; defaults to `process.exit`. */
	readonly exit?: (code: number) => void;
}

/** The executable entrypoint owns signal wiring and shutdown. */
export async function serveApplication(
	start: () => Promise<BootstrappedApp>,
	options: ServeApplicationOptions = {},
): Promise<HttpBootstrappedApp> {
	let app: HttpBootstrappedApp;

	try {
		const started = await start();

		if (!started.server) {
			await started.application.stop({ reason: 'HTTP_STARTUP_FAILED' });
			throw new Error('HTTP transport did not start.');
		}

		app = started;
	} catch (error) {
		if (options.exitOnFailure !== true) {
			throw error;
		}

		console.error(bootFailureMessage(error));
		(options.exit ?? process.exit)(1);

		throw error;
	}

	const { LifecycleCoordinator, installGracefulShutdownSignals } =
		await import('@getstrata/core/lifecycle/gracefulShutdown');

	// The boot snapshot's timeout, not one read again from the process environment.
	const lifecycle = new LifecycleCoordinator({ ownerTimeoutMs: app.config.shutdownTimeoutMs });

	lifecycle.register(
		'application',
		async () => {
			const result = await app.application.stop({ reason: 'SIGNAL' });

			if (!result.successful) {
				throw new Error('Application shutdown did not complete cleanly.');
			}
		},
		'stop',
	);
	// A supervising `strata start` or `strata dev` that dies, even by SIGKILL, stops the server
	// through the same graceful path as SIGTERM.
	installGracefulShutdownSignals(undefined, lifecycle, {
		supervisorPid: app.config.supervisorPid,
	});
	console.log(
		`Listening on ${app.server.hostname}:${app.server.port} (${app.config.environment ?? 'production'}, APP_URL ${new URL(app.config.appUrl).origin})`,
	);

	return app;
}

export type { ServeApplicationOptions };
