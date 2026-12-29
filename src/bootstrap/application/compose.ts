import { redacted } from '../bootRefusal';
import { getRouteInventory } from '../routeCompiler';

import type { BootMode, BootstrapOptions, BootstrappedApp, BootstrappedAppFor } from './boot';
import { buildServices } from './buildServices';
import {
	accountCommands,
	checkEnvironment,
	checkModelKeys,
	readModels,
	type RegisteredModels,
	rotateStoredEncryption,
} from './commands';
import {
	type BootEnvironment,
	type BootRequest,
	configure,
	resolveBootEnvironment,
} from './configure';
import { declare } from './declare';
import type { ApplicationInput } from './definition';
import { describeApplication } from './inspection';
import { openBootLogSink } from './logging';
import { prepare } from './prepare';
import { type ResolvedDefinition, resolveDefinition } from './resolvedDefinition';
import { bootResult } from './result';
import { startApplication, type Started } from './start';

type Environment = Readonly<Record<string, string | undefined>>;

/**
 * One boot, phase after phase: each takes what the one before it returned, and none fills in
 * what another left open. `finish` reads the application that has started.
 */
async function run<T>(
	request: BootRequest,
	finish: (started: Started) => T | Promise<T>,
): Promise<T> {
	const { logging } = request.definition;

	const sink = request.options.testing?.log;

	const log = await openBootLogSink(sink ? { ...logging, sink, closeSink: false } : logging);

	try {
		const configured = configure(request, log);

		const declared = await declare(configured);

		const prepared = await prepare(declared);

		const assembled = buildServices(prepared);

		const started = await startApplication(assembled);

		try {
			return await finish(started);
		} catch (error) {
			await started.context.application.stop({ reason: 'STARTUP_FAILED' });
			throw error;
		}
	} catch (error) {
		// What a failed boot had logged by then may explain it.
		await log.close().catch(() => undefined);
		throw error;
	}
}

/** Every failure of a boot leaves without the secrets it may quote. */
async function redacting<T>(environment: Environment, work: () => Promise<T>): Promise<T> {
	try {
		return await work();
	} catch (error) {
		throw redacted(error, environment);
	}
}

/** The commands, boots and checks of one definition; `root` is the directory that holds `src`. */
export function composeApplication(app: ApplicationInput, { root }: { readonly root: string }) {
	const definition: ResolvedDefinition = resolveDefinition(app, root);

	/** Boots the application in `options.mode` (command when omitted) and returns that mode's result. */
	function boot<M extends BootMode = 'command'>(
		options?: BootstrapOptions & { readonly mode?: M },
	): Promise<BootstrappedAppFor<NoInfer<M>>>;
	function boot(options: BootstrapOptions = {}): Promise<BootstrappedApp> {
		const environment = options.environment ?? process.env;

		return redacting(environment, async () =>
			run(
				{ definition, options, environment: resolveBootEnvironment(definition, environment) },
				bootResult,
			),
		);
	}

	const commandBoot = (environment: BootEnvironment) =>
		redacting(environment.env, async () =>
			run({ definition, options: { mode: 'command' }, environment }, bootResult),
		);

	/** Compile the application route inventory without acquiring a transport or probing live data. */
	function inspectRoutes(environment: Environment) {
		const request = {
			definition,
			options: { mode: 'command' },
			environment: resolveBootEnvironment(definition, environment),
			inspecting: true,
		} as const;

		return redacting(environment, async () =>
			run(request, async (started) => {
				const inspected = {
					inventory: getRouteInventory(started.routes),
					details: describeApplication(started),
				};

				await started.context.dispose();

				return inspected;
			}),
		);
	}

	return Object.freeze({
		root: definition.root,
		definition: app,
		boot,
		loadModules: definition.files.modules,
		/** The settings a boot in `environment` reads: the application's defaults under it. */
		settings: (environment: Environment) => resolveBootEnvironment(definition, environment).env,
		checkEnvironment: (environment: Environment) => checkEnvironment(definition, environment),
		checkModelKeys: (environment: Environment) => checkModelKeys(definition, environment),
		inspectRoutes,
		migrations: Object.freeze({
			...definition.migrations.commands,
			readModels: <T>(
				environment: Environment,
				work: (registered: RegisteredModels) => Promise<T>,
			) => readModels(definition, environment, work),
		}),
		accountCommands: accountCommands(definition, commandBoot),
		rotateEncryption: (environment: Environment) =>
			rotateStoredEncryption(definition, commandBoot, environment),
	});
}

/** What the CLI, scripts and tools run for one application. */
export type ComposedApplication = ReturnType<typeof composeApplication>;
