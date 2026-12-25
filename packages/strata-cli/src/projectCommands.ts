import { parseArgs } from 'node:util';

import { withCommandCleanup } from './commandCleanup.ts';
import { loadApplication } from './loadApplication.ts';
import type { ApplicationCommand, CommandContract, StrataAppConfig } from './types.ts';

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
async function bootCommandContext(
	app: StrataAppConfig,
	signal?: () => AbortSignal | undefined,
	environment?: Readonly<Record<string, string | undefined>>,
) {
	const application = await (await loadApplication(app)).boot({ mode: 'command', environment });

	const { config, invoke, operations, outbox, queue, services, url } = application;

	const context: Pick<
		Parameters<ApplicationCommand['run']>[0],
		'app' | 'services' | 'withDatabase' | 'withWorkspace'
	> = {
		app: { config, invoke, operations, outbox, queue, url },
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
	parseApplicationCommand,
	runApplicationCommand,
	validateProjectCommand,
};
