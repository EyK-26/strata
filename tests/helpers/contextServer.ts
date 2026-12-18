import type { StopResult } from '@getstrata/core/contracts/application';
import { CORE_LOGGER_TOKEN } from '@getstrata/core/contracts/serviceTokens';
import {
	installGracefulShutdownSignals,
	LifecycleCoordinator,
	resolveShutdownTimeoutMs,
} from '@getstrata/core/lifecycle/gracefulShutdown';
import type { LogWriter } from '@getstrata/core/logging/logger';
import { isProductionEnv } from '@getstrata/core/runtime/appEnv';

import {
	type AppContextOptions,
	type ApplicationContextHandle,
	collectProviders,
	createApplicationContext,
} from '../../src/bootstrap/context';
import {
	type AppRouteMap,
	assertAppDependenciesComplete,
	type ServiceProvider,
} from '../../src/bootstrap/contracts';
import { createRoutes } from '../../src/bootstrap/createRoutes';
import { createInProcessCronResource } from '../../src/bootstrap/inProcessCron';
import { type NativeServerOptions, webServerResource } from '../../src/bootstrap/web/server';

export interface AppOptions extends AppContextOptions {
	readonly providers?: readonly ServiceProvider[];
	/** Environment for the core providers and route settings; defaults to the process environment. */
	readonly environment?: Readonly<Record<string, string | undefined>>;
	readonly port: number;
	readonly native?: NativeServerOptions;
	readonly cron?: Readonly<{
		schedule: import('@getstrata/core/scheduler/schedule').Schedule;
		options: import('../../src/bootstrap/inProcessCron').InProcessCronSettings;
	}>;
	/** Clock for the signal handler's repeated-signal window. */
	readonly signalClock?: () => number;
}

class App {
	private startup?: Promise<void>;
	private readonly owner: ApplicationContextHandle;
	private readonly shutdownTimeoutMs: number;
	private uninstallSignals?: () => void;
	private readonly signalClock?: () => number;
	constructor(options: AppOptions) {
		this.signalClock = options.signalClock;
		const environment = Object.freeze({ ...(options.environment ?? process.env) });

		// Provider boot (which assigns this) always completes before any transport setup runs.
		let routes!: AppRouteMap;

		let logger: LogWriter | undefined;

		const cron = options.cron;

		const finalProvider: ServiceProvider = {
			name: 'http.routes',
			boot: ({ dependencies, container }) => {
				logger = container.has(CORE_LOGGER_TOKEN)
					? container.resolve(CORE_LOGGER_TOKEN)
					: undefined;
				assertAppDependenciesComplete(dependencies);
				routes = createRoutes(dependencies, {
					token: environment.METRICS_TOKEN,
					production: isProductionEnv(environment),
				});
			},
		};

		const fromScope = options.providersFromScope;

		this.shutdownTimeoutMs =
			options.definition.shutdownTimeoutMs ?? resolveShutdownTimeoutMs(environment);

		this.owner = createApplicationContext(options.providers ?? collectProviders([], environment), {
			...options,
			providersFromScope: (scope) => [...(fromScope?.(scope) ?? []), finalProvider],
			definition: {
				...options.definition,
				shutdownTimeoutMs: this.shutdownTimeoutMs,
				transports: [
					...(options.definition.transports ?? []),
					...(cron
						? [
								{
									name: 'scheduler.cron',
									async setup(
										scope: import('@getstrata/core/contracts/application').ProviderScope,
									) {
										await scope.acquire(createInProcessCronResource(cron.schedule, cron.options));
									},
								},
							]
						: []),
					{
						name: 'http',
						setup: async (scope) => {
							await scope.acquire(
								webServerResource({
									env: environment,
									port: options.port,
									native: options.native,
									routes,
									logger,
								}),
							);
						},
					},
				],
			},
		});
	}
	get application() {
		return this.owner.application;
	}
	serve(): Promise<void> {
		if (this.startup) {
			return this.startup;
		}

		this.startup = (async () => {
			await this.owner.start();
			const lifecycle = new LifecycleCoordinator({ ownerTimeoutMs: this.shutdownTimeoutMs });

			lifecycle.register(
				'application',
				async () => {
					const result = await this.owner.application.stop({ reason: 'SIGNAL' });

					if (!result.successful) {
						throw new Error('Application shutdown is incomplete.');
					}
				},
				'stop',
			);
			this.uninstallSignals = installGracefulShutdownSignals(
				undefined,
				lifecycle,
				this.signalClock ? { now: this.signalClock } : {},
			);
		})();

		return this.startup;
	}
	shutdown(reason = 'MANUAL'): Promise<StopResult> {
		const stop = this.owner.application.stop({ reason });

		const uninstall = () => this.uninstallSignals?.();

		void stop.then(uninstall, uninstall);

		return stop;
	}
	stop(): Promise<StopResult> {
		return this.shutdown();
	}
}

export default App;
