import { existsSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import type { ApplicationCommandMap, StrataAppConfig, StrataFileConfig } from './types.ts';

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
		const loaded = (await import(pathToFileURL(app.application).href)) as {
			loadAppModules?: () => Promise<
				readonly {
					readonly name: string;
					readonly commands?: ApplicationCommandMap;
				}[]
			>;
		};

		const owners = new Map([...commands.keys()].map((name) => [name, appRelativeRegistry(app)]));

		for (const module of (await loaded.loadAppModules?.()) ?? []) {
			for (const [name, command] of Object.entries(module.commands ?? {}).sort(([a], [b]) =>
				a.localeCompare(b),
			)) {
				const owner = `module "${module.name}"`;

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

export { loadAppCommands, resolveApp };
