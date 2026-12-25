import type { Application, ApplicationDefinition } from '@getstrata/core/contracts/application';
import type { AppDependencies } from '@getstrata/core/contracts/di';
import {
	CORE_HTTP_CLEANUP_TOKEN,
	CORE_HTTP_THROTTLE_STORE_TOKEN,
	CORE_LOGGER_TOKEN,
	type SharedThrottleStore,
} from '@getstrata/core/contracts/serviceTokens';
import type { ServiceResolver } from '@getstrata/core/contracts/token';
import type { ThrottleStore } from '@getstrata/core/http/throttleMiddleware';
import { appLogger, type LogWriter, runWithLogger } from '@getstrata/core/logging/logger';
import { createApplication } from '@getstrata/core/runtime/application';

import { assertAppDependenciesComplete, type MutableAppDependencies } from '../contracts';
import { HTTP_PERSISTENCE_OPTIONS } from '../httpPersistence';
import { withApplicationModelScope } from '../modelInvocation';
import type { HttpPersistenceOptions, PersistenceInvocation } from '../persistenceContracts';
import { createPersistenceInvocation } from '../persistenceInvocation';

import type { AssemblyContext, AssemblyStep } from './assembly';
import { createBootContainer } from './bootContainer';

/** Every HTTP kernel of one application counts against the same store; closed with the app. */
function sharedThrottleStore(onCleanup: (callback: () => void) => void): SharedThrottleStore {
	let store: ThrottleStore | undefined;

	return Object.freeze({
		resolve(create: () => ThrottleStore) {
			if (!store) {
				const created = create();

				try {
					onCleanup(() => created.dispose());
				} catch (error) {
					created.dispose();
					throw error;
				}

				store = created;
			}

			return store;
		},
	});
}

export type InitializedAppContext = {
	/** Reads what this boot published, by token. */
	readonly container: ServiceResolver;
	readonly dependencies: AppDependencies;
	readonly application: Application;
	readonly invoke: PersistenceInvocation;
	drain(): Promise<void>;
	flush(): Promise<void>;
	dispose(): Promise<void>;
};

export interface ApplicationContextOptions {
	readonly definition: ApplicationDefinition;
	readonly logger?: LogWriter;
	readonly connection: string;
	readonly http?: HttpPersistenceOptions;
	/**
	 * The assembly steps of this boot, selected once the canonical provider scope exists. All
	 * their `register` functions run during setup, then all their `boot` functions during boot.
	 */
	readonly providersFromScope: (
		scope: import('@getstrata/core/contracts/application').ProviderScope,
	) => readonly AssemblyStep[];
	readonly onConstructed?: (
		handle: Readonly<{ application: Application; invoke: PersistenceInvocation }>,
	) => undefined;
}

async function runProviderPhase(
	providers: readonly AssemblyStep[],
	phase: 'register' | 'boot',
	context: AssemblyContext,
): Promise<void> {
	for (const provider of providers) {
		await provider[phase]?.(context);
	}
}

/** No provider or pool effects occur until the single canonical application starts. */
export interface ApplicationContextHandle {
	readonly application: Application;
	readonly invoke: PersistenceInvocation;
	start(): Promise<InitializedAppContext>;
}

/**
 * Runs the framework's assembly steps inside one provider of the canonical application, which
 * owns their cleanup phases.
 */
export function createApplicationContext(
	options: ApplicationContextOptions,
): ApplicationContextHandle {
	if (!options) {
		throw new TypeError('Explicit application definition and connection are required.');
	}

	const container = createBootContainer();

	if (options.http) {
		container.set(HTTP_PERSISTENCE_OPTIONS, Object.freeze({ ...options.http }));
	}

	const cleanups: Record<'drain' | 'flush' | 'close', Array<() => void | Promise<void>>> = {
		drain: [],
		flush: [],
		close: [],
	};

	const started = new Set<string>();

	const results = new Map<string, Promise<void>>();

	const phase = (name: 'drain' | 'flush' | 'close'): Promise<void> => {
		const old = results.get(name);

		if (old) {
			return old;
		}

		started.add(name);
		const result = Promise.resolve().then(async () => {
			const errors: unknown[] = [];

			for (const callback of cleanups[name].splice(0).reverse()) {
				try {
					await callback();
				} catch (error) {
					errors.push(error);
				}
			}

			if (errors.length) {
				throw new AggregateError(errors, `Provider ${name} failed.`);
			}
		});

		results.set(name, result);
		void result.catch(() => {});

		return result;
	};

	// These closures are used only after application is assigned, during start/run.
	let application: Application;

	const configuredLogger = (): LogWriter | undefined =>
		options.logger ??
		(container.has(CORE_LOGGER_TOKEN) ? container.resolve(CORE_LOGGER_TOKEN) : undefined);

	const withLogger = <T>(work: () => T): T => {
		const logger = configuredLogger();

		return logger ? runWithLogger(logger, work) : work();
	};

	const invoke: PersistenceInvocation = (...args) =>
		withLogger(() => createPersistenceInvocation(application, options.connection)(...args));

	const dependencies: MutableAppDependencies = { container, invoke };

	// Keep infrastructure invocations unselected. The public application and its
	// context expose the same command boundary after startup.
	const invokeCommand =
		options.http?.tenancy === 'none' ? withApplicationModelScope(invoke) : invoke;

	const context: AssemblyContext = {
		container,
		dependencies,
		invoke,
		onCleanup(callback, name = 'close') {
			if (!['drain', 'flush', 'close'].includes(name)) {
				throw new TypeError('Unknown provider cleanup phase.');
			}

			if (started.has('close')) {
				throw new Error('Cannot register cleanup on a disposed application context.');
			}

			if (started.has(name)) {
				throw new Error('Cannot register cleanup after its phase started.');
			}

			cleanups[name].push(callback);
		},
	};

	container.set(CORE_HTTP_CLEANUP_TOKEN, (callback: () => void | Promise<void>) =>
		context.onCleanup(callback),
	);
	container.set(
		CORE_HTTP_THROTTLE_STORE_TOKEN,
		sharedThrottleStore((callback) => context.onCleanup(callback)),
	);
	let selectedProviders: readonly AssemblyStep[] = [];

	application = createApplication({
		...options.definition,
		// Owner warnings use the application's logger, resolved when they are written.
		logger: options.definition.logger ?? {
			warn: (message, context) => (configuredLogger() ?? appLogger).warn(message, context),
		},
		providers: [
			...options.definition.providers,
			{
				name: 'bootstrap.providers',
				setup: async (scope) => {
					// Register resource ownership BEFORE register/boot may partially acquire anything.
					await scope.acquire({
						name: 'bootstrap.providers',
						open: () => ({ ok: true, value: context }),
						drain: () => phase('drain'),
						flush: () => phase('flush'),
						close: () => phase('close'),
					});
					selectedProviders = [...options.providersFromScope(scope)];
					await withLogger(() => runProviderPhase(selectedProviders, 'register', context));
				},
				boot: async () => {
					await withLogger(() => runProviderPhase(selectedProviders, 'boot', context));
					assertAppDependenciesComplete(dependencies);
				},
			},
		],
	});
	options.onConstructed?.(Object.freeze({ application, invoke }));
	let startup: Promise<InitializedAppContext> | undefined;

	return Object.freeze({
		application,
		invoke: invokeCommand,
		start: () =>
			(startup ??= (async () => {
				await application.start();
				assertAppDependenciesComplete(dependencies);

				return Object.freeze({
					container,
					dependencies,
					application,
					invoke: invokeCommand,
					drain: () => phase('drain'),
					flush: () => phase('flush'),
					dispose: async () => {
						const result = await application.stop();

						if (!result.successful) {
							throw new Error('Application shutdown is incomplete.');
						}
					},
				});
			})()),
	});
}
