import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

import type { CommandBootstrappedApp } from '@getstrata/bootstrap/application';

import { withCommandCleanup } from './commandCleanup.ts';
import { commandDefinition } from './commandDefinitions.ts';
import { VERBOSE_HELP } from './commands/help.ts';
import { isApplicationCommand } from './resolveApp.ts';
import type { ApplicationCommand, ApplicationCommandMap, StrataAppConfig } from './types.ts';

const COMMAND_NAME = /^[a-z][a-z0-9-]*(?::[a-z][a-z0-9-]*)*$/;

const OPTION_NAME = /^[a-z][a-z0-9-]*$/;

function validateProjectCommand(name: string, command: ApplicationCommand): void {
	if (
		!COMMAND_NAME.test(name) ||
		!command.description?.trim() ||
		typeof command.run !== 'function'
	) {
		throw new Error(
			`Invalid command ${JSON.stringify(name)}. Use a lowercase command name and supply description and run.`,
		);
	}

	const argumentsByName = new Set<string>();

	let optional = false;

	for (const argument of command.arguments ?? []) {
		if (
			!OPTION_NAME.test(argument.name) ||
			argumentsByName.has(argument.name) ||
			(optional && !argument.optional)
		) {
			throw new Error(
				`Invalid argument ${JSON.stringify(argument.name)} for ${name}. Use unique names and put optional arguments last.`,
			);
		}

		argumentsByName.add(argument.name);
		optional ||= argument.optional === true;
	}

	for (const [option, spec] of Object.entries(command.options ?? {})) {
		if (
			!OPTION_NAME.test(option) ||
			option === 'help' ||
			option === 'verbose' ||
			!['boolean', 'string'].includes(spec.type)
		) {
			throw new Error(
				`Invalid option --${option} for ${name}. Use a unique long option other than --help or --verbose and choose boolean or string.`,
			);
		}
	}
}

/** Load default exports under the given command directory in lexical path order. */
async function discoverCommands(directory: string): Promise<ApplicationCommandMap> {
	let files: string[];

	try {
		files = Array.from(new Bun.Glob('**/*.ts').scanSync({ cwd: directory })).sort();
	} catch (error) {
		if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
			return {};
		}

		throw error;
	}

	const discovered = new Map<string, { command: ApplicationCommand; file: string }>();

	for (const file of files) {
		if (file.endsWith('.d.ts') || file.endsWith('.test.ts')) {
			continue;
		}

		const path = join(directory, file);

		const loaded: unknown = await import(pathToFileURL(path).href);

		const command =
			typeof loaded === 'object' && loaded !== null && 'default' in loaded
				? loaded.default
				: undefined;

		if (
			!isApplicationCommand(command) ||
			!('name' in command) ||
			typeof command.name !== 'string' ||
			!command.name
		) {
			throw new Error(
				`Expected a default command export with a name, description and handler in ${path}.`,
			);
		}

		if (commandDefinition(command.name)) {
			throw new Error(
				`Application command "${command.name}" in ${join(directory, file)} conflicts with a built-in Strata command. Rename the application command.`,
			);
		}

		const existing = discovered.get(command.name);

		if (existing) {
			throw new Error(
				`Duplicate application command "${command.name}" in ${existing.file} and ${file}. Choose a unique command name.`,
			);
		}

		discovered.set(command.name, { command, file });
	}

	return Object.fromEntries([...discovered].map(([name, { command }]) => [name, command]));
}

function printApplicationCommandHelp(name: string, command: ApplicationCommand): void {
	const args = command.arguments ?? [];

	const options = Object.entries(command.options ?? {});

	const usage =
		command.usage ??
		[
			...args.map(({ name, optional }) => (optional ? `[${name}]` : `<${name}>`)),
			...options.map(([name, spec]) =>
				spec.type === 'boolean' ? `[--${name}]` : `[--${name} <value>]`,
			),
		].join(' ');

	const details = [
		...args.flatMap(({ name, description }) => (description ? [`  ${name}  ${description}`] : [])),
		...options.flatMap(([name, { description }]) =>
			description ? [`  --${name}  ${description}`] : [],
		),
	];

	console.log(
		[
			`Usage: bun strata ${name}${usage ? ` ${usage}` : ''}`,
			command.description,
			...details,
			VERBOSE_HELP,
		].join('\n'),
	);
}

function parseApplicationCommand(name: string, command: ApplicationCommand, args: string[]) {
	const { values, positionals } = parseArgs({
		args,
		options: command.options,
		allowPositionals: true,
	});

	const declarations = command.arguments ?? [];

	if (positionals.length > declarations.length) {
		throw new Error(`${name} received too many arguments. Use --help for usage.`);
	}

	const argumentsByName = Object.fromEntries(
		declarations.map(({ name: argument, optional }, index) => {
			const value = positionals[index];

			if (value === undefined && !optional) {
				throw new Error(`${name} requires <${argument}>. Use --help for usage.`);
			}

			return [argument, value];
		}),
	);

	return { args: argumentsByName, options: values };
}

/**
 * Boot the application in command mode, with what a command or the tinker prompt works with.
 * `signal` gives what cancels the workspace invocation being started.
 */
async function bootCommandContext(app: StrataAppConfig, signal?: () => AbortSignal | undefined) {
	if (!app.application) {
		throw new Error('Application commands require an application entry in strata.config.ts.');
	}

	const { createApp } = (await import(pathToFileURL(app.application).href)) as {
		createApp?: (options: { migrate: false; mode: 'command' }) => Promise<CommandBootstrappedApp>;
	};

	if (typeof createApp !== 'function') {
		throw new Error(
			`The application entry ${app.application} must export createApp to run application commands.`,
		);
	}

	const application = await createApp({ migrate: false, mode: 'command' });

	const { config, invoke, outbox, queue } = application;

	const context: Pick<
		Parameters<ApplicationCommand['run']>[0],
		'app' | 'withDatabase' | 'withWorkspace'
	> = {
		app: { config, invoke, outbox, queue },
		withDatabase: (work) => invoke({ kind: 'command' }, ({ database }) => work(database)),
		async withWorkspace(workspaceId, work) {
			const tenantId = Number(workspaceId);

			if (!workspaceId || !/^[1-9]\d*$/.test(workspaceId) || !Number.isSafeInteger(tenantId)) {
				throw new Error('workspace-id must be a positive integer.');
			}

			return invoke(
				{ kind: 'command', tenant: { id: tenantId }, signal: signal?.() },
				({ database, policy }) => policy.run(database, { kind: 'tenant', tenantId }, work),
			);
		},
	};

	return { application, context };
}

async function runApplicationCommand(
	app: StrataAppConfig,
	command: ApplicationCommand,
	input: ReturnType<typeof parseApplicationCommand>,
): Promise<void> {
	const { application, context } = await bootCommandContext(app);

	await withCommandCleanup(
		async () => {
			await command.run({ ...input, ...context });
		},
		() => application.context.dispose(),
	);
}

export {
	bootCommandContext,
	discoverCommands,
	parseApplicationCommand,
	printApplicationCommandHelp,
	runApplicationCommand,
	validateProjectCommand,
};
