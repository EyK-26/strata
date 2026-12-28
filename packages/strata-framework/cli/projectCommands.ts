import { loadApplication } from './loadApplication.ts';
import type { ApplicationCommand, CommandInput, StrataAppConfig } from './types.ts';
import { withApplication } from './withApplication.ts';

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

/** The application booted for a command, in the environment the command was started in. */
async function bootCommand(app: StrataAppConfig, environment: CommandInput['environment']) {
	return (await loadApplication(app)).boot({ mode: 'command', environment });
}

/** What of a booted application a command or a tinker session reaches. */
function commandContext(
	booted: Awaited<ReturnType<typeof bootCommand>>,
	signal?: () => AbortSignal | undefined,
): Pick<
	Parameters<ApplicationCommand['run']>[0],
	'app' | 'services' | 'withDatabase' | 'withWorkspace' | 'forEachWorkspace'
> {
	const { commandScope, config, invoke, operations, outbox, queue, services, url } = booted;

	return {
		app: { config, invoke, operations, outbox, queue, url },
		services,
		withDatabase: (work) => commandScope.withDatabase(work, signal?.()),
		withWorkspace: (workspaceId, work) => commandScope.withWorkspace(workspaceId, work, signal?.()),
		forEachWorkspace: (work) => commandScope.forEachWorkspace(work, signal?.()),
	};
}

async function runApplicationCommand(
	app: StrataAppConfig,
	command: ApplicationCommand,
	{ args, options, environment }: Omit<CommandInput, 'rest'>,
): Promise<void> {
	await withApplication(
		() => bootCommand(app, environment),
		(booted) => command.run({ args, options, ...commandContext(booted) }),
	);
}

export { bootCommand, commandContext, runApplicationCommand, validateProjectCommand };
