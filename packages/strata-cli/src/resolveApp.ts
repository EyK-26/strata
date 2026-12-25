import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { findApplicationRoot } from '@getstrata/core/runtime/appEnv';

import { loadApplication } from './loadApplication.ts';
import type {
	ApplicationCommand,
	ApplicationCommandMap,
	NamedCommand,
	StrataAppConfig,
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

type DefinitionChoices = {
	readonly views: boolean;
	readonly rls: boolean;
	/** What `defineAuth` returned; undefined for an application without accounts. */
	readonly auth: Readonly<Record<string, unknown>> | undefined;
	readonly definition: Readonly<Record<string, unknown>>;
};

/**
 * What the definition in src/app.ts switches on. The file is imported: the definition is inert,
 * and only its value says what it selects.
 */
async function definitionChoices(root: string): Promise<DefinitionChoices | undefined> {
	if (!(await Bun.file(join(root, 'src/app.ts')).exists())) {
		return undefined;
	}

	const { importApplicationFile } = await import('@getstrata/bootstrap/discovery');

	const definition: unknown = (await importApplicationFile(root, 'src/app.ts', process.env))
		.default;

	if (typeof definition !== 'object' || definition === null) {
		throw new Error(
			'src/app.ts has no default export; write "export default defineApplication({ ... })".',
		);
	}

	const declared: Record<string, unknown> = Object.fromEntries(Object.entries(definition));

	const { auth } = declared;

	return {
		views: declared.frontend === 'react',
		rls: declared.tenancy === 'rls',
		auth:
			typeof auth === 'object' && auth !== null
				? Object.fromEntries(Object.entries(auth))
				: undefined,
		definition: declared,
	};
}

/** The application around `cwd`: conventions, no configuration file. */
async function resolveApp(cwd = process.cwd()): Promise<StrataAppConfig> {
	const root = findApplicationRoot(cwd) ?? resolve(cwd);

	if (!existsSync(join(root, 'src/app.ts'))) {
		return { root };
	}

	const seed = join(root, 'src/db/seed.ts');

	return {
		root,
		application: join(root, 'src/app.ts'),
		server: join(import.meta.dir, 'serveEntry.ts'),
		seed: existsSync(seed) ? seed : undefined,
		capabilities: {
			// Told by the files: listing commands runs nothing of the application.
			views: existsSync(join(root, 'resources/js')),
			redisQueue: process.env.QUEUE_DRIVER?.trim() === 'redis',
		},
	};
}

function isNamed(command: ApplicationCommand): command is NamedCommand {
	return 'name' in command && typeof command.name === 'string' && command.name !== '';
}

/** `value` as a command `strata` can run, named by itself. `source` is where it was declared. */
function namedCommand(value: unknown, source: string): NamedCommand {
	const name =
		typeof value === 'object' && value !== null && 'name' in value ? value.name : undefined;

	const named = typeof name === 'string' && name ? ` ${JSON.stringify(name)}` : '';

	if (lacksDescription(value)) {
		throw new Error(
			`The command${named} in ${source} has no description. Add a one-line description.`,
		);
	}

	if (!isApplicationCommand(value) || !isNamed(value)) {
		throw new Error(
			`Invalid command${named} in ${source}: a command has a name, a description and a run handler.`,
		);
	}

	return value;
}

/** The commands `root` declares in src/commands, with the file of each. */
async function discoverCommands(
	root: string,
): Promise<readonly { readonly command: NamedCommand; readonly source: string }[]> {
	const { discover } = await import('@getstrata/bootstrap/discovery');

	const found = await discover('commands', root, { environment: process.env });

	return found.map(({ value, location }) => ({
		command: namedCommand(value, location),
		source: location,
	}));
}

/** The application's modules, when it has any. */
async function loadModules(app: StrataAppConfig): Promise<readonly unknown[]> {
	if (!app.application || !existsSync(join(app.root, 'src/modules'))) {
		return [];
	}

	const modules: unknown = await (
		await loadApplication(app)
	).loadModules({ environment: process.env });

	if (!Array.isArray(modules)) {
		throw new Error('Expected a module array from src/modules.');
	}

	return modules;
}

/**
 * The commands of src/commands and of the modules, found without starting the application.
 * `reserved` names the commands the application may not replace.
 */
async function loadAppCommands(
	app: StrataAppConfig,
	reserved: (name: string) => boolean = () => false,
): Promise<ApplicationCommandMap> {
	const commands = new Map<string, { command: NamedCommand; owner: string }>();

	const add = (command: NamedCommand, owner: string) => {
		if (reserved(command.name)) {
			throw new Error(
				`Application command "${command.name}" in ${owner} conflicts with a built-in Strata command. Rename the application command.`,
			);
		}

		const previous = commands.get(command.name);

		if (previous && previous.command !== command) {
			throw new Error(
				`Duplicate application command "${command.name}" in ${previous.owner} and ${owner}. Choose unique command names.`,
			);
		}

		commands.set(command.name, { command, owner });
	};

	for (const { command, source } of await discoverCommands(app.root)) {
		add(command, source);
	}

	for (const module of await loadModules(app)) {
		if (
			typeof module !== 'object' ||
			module === null ||
			!('name' in module) ||
			typeof module.name !== 'string'
		) {
			throw new Error('Expected a named module in src/modules.');
		}

		const owner = `module "${module.name}"`;

		const declared: unknown = 'commands' in module ? module.commands : [];

		if (declared === undefined) {
			continue;
		}

		if (!Array.isArray(declared)) {
			throw new Error(`Expected a command list in ${owner}.`);
		}

		for (const command of declared) {
			add(namedCommand(command, owner), owner);
		}
	}

	return Object.fromEntries([...commands].map(([name, { command }]) => [name, command]));
}

export {
	definitionChoices,
	discoverCommands,
	isApplicationCommand,
	lacksDescription,
	loadAppCommands,
	resolveApp,
};
