import { existsSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import type {
	ApplicationCommand,
	ApplicationCommandMap,
	StrataAppConfig,
	StrataFileConfig,
} from './types.ts';

/** A command in all but its description. */
function lacksDescription(value: unknown): boolean {
	return (
		typeof value === 'object' &&
		value !== null &&
		'run' in value &&
		typeof value.run === 'function' &&
		(!('description' in value) || value.description === undefined || value.description === '')
	);
}

function isApplicationCommand(value: unknown): value is ApplicationCommand {
	if (
		typeof value !== 'object' ||
		value === null ||
		!('description' in value) ||
		typeof value.description !== 'string' ||
		!('run' in value) ||
		typeof value.run !== 'function'
	) {
		return false;
	}

	if ('arguments' in value && value.arguments !== undefined) {
		if (
			!Array.isArray(value.arguments) ||
			!value.arguments.every(
				(argument: unknown) =>
					typeof argument === 'object' &&
					argument !== null &&
					'name' in argument &&
					typeof argument.name === 'string' &&
					(!('optional' in argument) ||
						argument.optional === undefined ||
						typeof argument.optional === 'boolean') &&
					(!('description' in argument) ||
						argument.description === undefined ||
						typeof argument.description === 'string'),
			)
		) {
			return false;
		}
	}

	if ('options' in value && value.options !== undefined) {
		if (
			typeof value.options !== 'object' ||
			value.options === null ||
			Array.isArray(value.options)
		) {
			return false;
		}

		const options: unknown[] = Object.values(value.options);

		return options.every(
			(option) =>
				typeof option === 'object' &&
				option !== null &&
				'type' in option &&
				(option.type === 'boolean' || option.type === 'string') &&
				(!('description' in option) ||
					option.description === undefined ||
					typeof option.description === 'string'),
		);
	}

	return true;
}

function firstExisting(root: string, candidates: string[]): string | undefined {
	for (const candidate of candidates) {
		const absolutePath = join(root, candidate);

		if (existsSync(absolutePath)) {
			return absolutePath;
		}
	}

	return undefined;
}

function resolvePath(
	root: string,
	value: string | undefined,
	fallbacks: string[],
): string | undefined {
	if (value) {
		return isAbsolute(value) ? value : join(root, value);
	}

	return firstExisting(root, fallbacks);
}

async function loadFileConfig(root: string): Promise<StrataFileConfig> {
	const configPath = firstExisting(root, ['strata.config.ts', 'strata.config.js']);

	if (!configPath) {
		return {};
	}

	const loaded = (await import(pathToFileURL(configPath).href)) as {
		default?: StrataFileConfig;
	} & StrataFileConfig;

	return loaded.default ?? loaded;
}

async function resolveApp(cwd = process.cwd()): Promise<StrataAppConfig> {
	const root = resolve(cwd);

	const file = await loadFileConfig(root);

	return {
		root,
		capabilities: file.capabilities,
		application: resolvePath(root, file.application, []),
		schedule: resolvePath(root, file.schedule, []),
		preload: resolvePath(root, file.preload, [
			'src/bootstrap/preload.ts',
			'src/bootstrap/preloadModules.ts',
		]),
		server: resolvePath(root, file.server, ['src/bootstrap/server.ts']),
		modulesDirectory: resolvePath(root, file.modulesDirectory, ['src/modules']),
		commandsModule: resolvePath(root, file.commands, ['src/cli/register.ts']),
		seed: resolvePath(root, file.seed, ['src/db/seed.ts']),
	};
}

async function loadRegisteredCommands(app: StrataAppConfig): Promise<ApplicationCommandMap> {
	if (!app.commandsModule) {
		return {};
	}

	const loaded = (await import(pathToFileURL(app.commandsModule).href)) as {
		commands?: ApplicationCommandMap;
		registerCommands?: () => ApplicationCommandMap | Promise<ApplicationCommandMap>;
	};

	return typeof loaded.registerCommands === 'function'
		? loaded.registerCommands()
		: (loaded.commands ?? {});
}

/** Command discovery imports declarations without starting the application. */
async function loadAppCommands(app: StrataAppConfig): Promise<ApplicationCommandMap> {
	const commands = new Map(Object.entries(await loadRegisteredCommands(app)));

	if (app.application && app.modulesDirectory && existsSync(app.modulesDirectory)) {
		const loaded: unknown = await import(pathToFileURL(app.application).href);

		if (
			typeof loaded !== 'object' ||
			loaded === null ||
			!('loadAppModules' in loaded) ||
			loaded.loadAppModules === undefined
		) {
			return Object.fromEntries(commands);
		}

		if (typeof loaded.loadAppModules !== 'function') {
			throw new Error(
				`The application entry ${app.application} must export loadAppModules as a function.`,
			);
		}

		const discovered: unknown = await loaded.loadAppModules();

		if (!Array.isArray(discovered)) {
			throw new Error(`Expected a module array from ${app.application} loadAppModules.`);
		}

		const modules: readonly unknown[] = discovered;

		const owners = new Map([...commands.keys()].map((name) => [name, appRelativeRegistry(app)]));

		for (const module of modules) {
			if (
				typeof module !== 'object' ||
				module === null ||
				!('name' in module) ||
				typeof module.name !== 'string'
			) {
				throw new Error(`Expected a named module from ${app.application} loadAppModules.`);
			}

			const owner = `module "${module.name}"`;

			const registry = 'commands' in module ? module.commands : undefined;

			if (registry === undefined) {
				continue;
			}

			if (typeof registry !== 'object' || registry === null || Array.isArray(registry)) {
				throw new Error(`Expected a command map in ${owner}.`);
			}

			const entries: [string, unknown][] = Object.entries(registry);

			for (const [name, command] of entries.sort(([a], [b]) => a.localeCompare(b))) {
				if (!isApplicationCommand(command)) {
					throw new Error(
						lacksDescription(command)
							? `Command "${name}" in ${owner} has no description. Add a one-line description.`
							: `Invalid command "${name}" in ${owner}. Supply a description and run handler.`,
					);
				}

				if (commands.has(name)) {
					throw new Error(
						`Duplicate application command "${name}" in ${owners.get(name)} and ${owner}. Choose unique command names.`,
					);
				}

				commands.set(name, command);
				owners.set(name, owner);
			}
		}
	}

	return Object.fromEntries(commands);
}

function appRelativeRegistry(app: StrataAppConfig): string {
	return app.commandsModule ? relative(app.root, app.commandsModule) : 'application registry';
}

export { isApplicationCommand, lacksDescription, loadAppCommands, resolveApp };
