import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

import type { CommandBootstrappedApp } from '@getstrata/bootstrap/application';

import { withCommandCleanup } from './commandCleanup.ts';
import { commandDefinition } from './commandDefinitions.ts';
import { isApplicationCommand, lacksDescription } from './resolveApp.ts';
import type {
	ApplicationCommand,
	ApplicationCommandMap,
	CommandContract,
	StrataAppConfig,
} from './types.ts';

const COMMAND_NAME = /^[a-z][a-z0-9-]*(?::[a-z][a-z0-9-]*)*$/;

const OPTION_NAME = /^[a-z][a-z0-9-]*$/;

function validateProjectCommand(name: string, command: ApplicationCommand): void {
	const described = (text: unknown) => typeof text === 'string' && text.trim() !== '';

	const refuse = (problem: string): never => {
		throw new Error(`Invalid command ${JSON.stringify(name)}. ${problem}`);
	};

	if (!COMMAND_NAME.test(name)) {
		refuse('Use a lowercase command name.');
	}

	if (!described(command.description)) {
		refuse('The description is missing.');
	}

	if (/[\r\n\u2028\u2029]/.test(command.description)) {
		refuse('The description is one line.');
	}

	if (typeof command.run !== 'function') {
		refuse('Supply run.');
	}

	const argumentsByName = new Set<string>();

	let optional = false;

	for (const argument of command.arguments ?? []) {
		if (
			!OPTION_NAME.test(argument.name) ||
			argumentsByName.has(argument.name) ||
			(optional && !argument.optional)
		) {
			refuse(
				`Invalid argument ${JSON.stringify(argument.name)}. Use unique names and put optional arguments last.`,
			);
		}

		if (!described(argument.description)) {
			refuse(`Describe the argument ${argument.name}.`);
		}

		argumentsByName.add(argument.name);
		optional ||= argument.optional === true;
	}

	const letters = new Set(['h']);

	for (const [option, spec] of Object.entries(command.options ?? {})) {
		if (
			!OPTION_NAME.test(option) ||
			option === 'help' ||
			option === 'verbose' ||
			!['boolean', 'string'].includes(spec.type)
		) {
			refuse(
				`Invalid option --${option}. Use a unique long option other than --help or --verbose and choose boolean or string.`,
			);
		}

		if (!described(spec.description)) {
			refuse(`Describe the option --${option}.`);
		}

		if (spec.short !== undefined) {
			if (!/^[A-Za-z]$/.test(spec.short) || letters.has(spec.short)) {
				refuse(`The short form of --${option} must be a single letter no other option uses.`);
			}

			letters.add(spec.short);
		}
	}

	if (command.examples?.some((example) => !described(example))) {
		refuse('Examples are nonempty command lines.');
	}
}

/** What `help` and the argument parser read from an application command. */
function applicationCommandContract(command: ApplicationCommand): CommandContract {
	const { description, arguments: declared, options, examples } = command;

	return { description, arguments: declared, options, examples, literalPositionals: true };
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
			const named =
				typeof command === 'object' &&
				command !== null &&
				'name' in command &&
				typeof command.name === 'string' &&
				command.name;

			if (lacksDescription(command)) {
				throw new Error(
					`The command${named ? ` ${JSON.stringify(named)}` : ''} in ${path} has no description. Add a one-line description.`,
				);
			}

			throw new Error(
				`Expected a default command export with a name, description and handler in ${path}.${
					named ? ` Check the command ${JSON.stringify(named)}.` : ''
				}`,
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

/**
 * `-l=5` as `--limit=5`: `parseArgs` would read the `=` as part of the value, and built-in
 * commands do not.
 */
function longForms(command: ApplicationCommand, args: string[]): string[] {
	const options = Object.entries(command.options ?? {});

	const end = args.indexOf('--');

	return args.map((arg, index) => {
		const match = /^-([A-Za-z])=(.*)$/s.exec(arg);

		const named = options.find(
			([, option]) => option.type === 'string' && option.short === match?.[1],
		);

		return match && named && (end < 0 || index < end) ? `--${named[0]}=${match[2]}` : arg;
	});
}

/** The values of a command line the definition accepts, keyed by argument and option name. */
function parseApplicationCommand(command: ApplicationCommand, args: string[]) {
	const { values, positionals } = parseArgs({
		args: longForms(command, args),
		options: command.options,
		allowPositionals: true,
	});

	const argumentsByName = Object.fromEntries(
		(command.arguments ?? []).map(({ name }, index) => [name, positionals[index]]),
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

	const { config, invoke, outbox, queue, services, url } = application;

	const context: Pick<
		Parameters<ApplicationCommand['run']>[0],
		'app' | 'services' | 'withDatabase' | 'withWorkspace'
	> = {
		app: { config, invoke, outbox, queue, url },
		services,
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
	applicationCommandContract,
	bootCommandContext,
	discoverCommands,
	parseApplicationCommand,
	runApplicationCommand,
	validateProjectCommand,
};
