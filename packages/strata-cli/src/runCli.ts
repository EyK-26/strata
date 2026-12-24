import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import packageJson from '../package.json' with { type: 'json' };

import { parseCommandArguments, UsageError, validateCommandArguments } from './commandArguments.ts';
import {
	cliCommands,
	type CommandDefinition,
	commandDefinition,
	scaffoldHandlers,
} from './commandDefinitions.ts';
import { listData, renderHelp, renderList } from './commands/help.ts';
import { presentError, presentVerbose } from './presentError.ts';
import {
	applicationCommandContract,
	parseApplicationCommand,
	runApplicationCommand,
	validateProjectCommand,
} from './projectCommands.ts';
import { loadAppCommands, resolveApp } from './resolveApp.ts';
import { escapeTerminal } from './scaffold/literals.ts';
import { closest } from './suggest.ts';
import type {
	ApplicationCommandMap,
	CommandContract,
	RunCliOptions,
	StrataAppConfig,
	StrataCommandMap,
} from './types.ts';

const HELP_FLAGS = new Set(['--help', '-h']);

/** `help` and `list` describe commands; they never run one or the application preload. */
function describesCommands(command: string): boolean {
	return commandDefinition(command)?.mode === 'help';
}

// Built-ins are independent of project commands. Only listing commands, naming an
// application command or allocating a new name needs the project registry.
async function commandsFor(
	app: StrataAppConfig,
	command: string,
	helpTarget: string | undefined,
	argv: readonly string[],
): Promise<ApplicationCommandMap> {
	const named = describesCommands(command) ? helpTarget : command;

	if (
		named !== undefined &&
		commandDefinition(named) &&
		!describesCommands(named) &&
		(named !== 'make:command' || argv.some((arg) => HELP_FLAGS.has(arg)) || named !== command)
	) {
		return {};
	}

	try {
		const appCommands = await loadAppCommands(app);

		for (const name of Object.keys(appCommands).sort()) {
			if (commandDefinition(name)) {
				throw new Error(
					`Application command "${name}" conflicts with a built-in Strata command. Rename the application command.`,
				);
			}

			const application = appCommands[name];

			if (!application) {
				throw new Error(`Missing application command definition for "${name}".`);
			}

			validateProjectCommand(name, application);
		}

		return appCommands;
	} catch (error) {
		if (!describesCommands(command)) {
			throw error;
		}

		console.error('Application commands unavailable. Showing built-ins only.');
		console.error(escapeTerminal(error instanceof Error ? error.message : String(error)));

		return {};
	}
}

/** The name `list` puts over the commands without a namespace. */
async function applicationName(root: string): Promise<string> {
	try {
		const { name }: { name?: unknown } = await Bun.file(join(root, 'package.json')).json();

		return typeof name === 'string' && name ? name : 'application';
	} catch {
		return 'application';
	}
}

/** Why the directory of `app` does not offer a command of the CLI. */
function unavailable(command: CommandDefinition, app: StrataAppConfig): string {
	const name = `bun strata ${command.name}`;

	if (command.mode !== 'help' && command.capability) {
		if (app.capabilities?.[command.capability] === false) {
			return `${name} is not available here: strata.config.ts turns off ${command.capability}.`;
		}
	}

	return app.application
		? `${name} is not available here: strata.config.ts sets no schedule entry.`
		: `${name} runs inside an application: strata.config.ts sets no application entry here.`;
}

function unknownCommand(name: string, commands: readonly string[]): string {
	const namespace = commands.some((command) => command.startsWith(`${name}:`));

	const suggestions = namespace ? [] : closest(name, commands);

	const hint = namespace
		? ` Run bun strata list ${name} to see its commands.`
		: suggestions.length
			? ` Did you mean ${suggestions.join(' or ')}?`
			: '';

	return escapeTerminal(
		`Unknown command: ${name}.${hint}\nRun bun strata list to see every command.`,
	);
}

/** The environment the command ran against, which names the logins of a failure. */
async function commandEnvironment(command: string, argv: readonly string[]) {
	if (!/^migrate(:|$)/.test(command) || !argv.includes('--test')) {
		return process.env;
	}

	const { testDatabaseEnvironment } = await import('./commands/migrate.ts');

	// Incomplete TEST_* settings are the failure being reported.
	return testDatabaseEnvironment({ ...process.env }).catch(() => process.env);
}

async function executeCli(options: RunCliOptions = {}): Promise<number> {
	const exitProcess = options.exitProcess ?? true;

	const argv = options.argv ?? process.argv.slice(2);

	if (argv.length === 1 && argv[0] === '--version') {
		console.log(`${packageJson.name} ${packageJson.version}`);

		return 0;
	}

	const commandIndex = argv.findIndex((arg) => arg !== '--verbose');

	const requested = argv[commandIndex] ?? 'list';

	const command = HELP_FLAGS.has(requested) ? 'list' : requested;

	const rest = commandIndex < 0 ? [] : argv.slice(commandIndex + 1);

	const helpTarget = command === 'help' ? rest.find((arg) => !arg.startsWith('-')) : undefined;

	const app = await resolveApp(options.cwd ?? process.cwd());

	const appCommands = options.commands ? {} : await commandsFor(app, command, helpTarget, argv);

	if (!options.allowBuiltinOverrides) {
		const conflict = [
			...Object.keys(options.commands ?? {}),
			...Object.keys(options.contracts ?? {}),
		]
			.sort()
			.find(commandDefinition);

		if (conflict) {
			throw new Error(`Command "${conflict}" is reserved by Strata. Choose a different name.`);
		}
	}

	const registry: StrataCommandMap = {
		...cliCommands(app),
		...(app.application ? (await import('./applicationCommands')).applicationCommands(app) : {}),
		...scaffoldHandlers(app, appCommands),
		...options.commands,
	};

	const contractOf = (name: string): CommandContract => {
		const declared =
			options.contracts && Object.hasOwn(options.contracts, name)
				? options.contracts[name]
				: undefined;

		const application = Object.hasOwn(appCommands, name) ? appCommands[name] : undefined;

		const contract =
			declared ?? (application ? applicationCommandContract(application) : commandDefinition(name));

		if (!contract?.description?.trim()) {
			throw new Error(
				`Command ${JSON.stringify(name)} has no description. Pass its definition in contracts.`,
			);
		}

		return contract;
	};

	const commandNames = [
		...new Set(['list', 'help', ...Object.keys(registry), ...Object.keys(appCommands)]),
	];

	const contracts = Object.fromEntries(commandNames.map((name) => [name, contractOf(name)]));

	const list = async (namespace?: string, json = false) => {
		const listing = { application: await applicationName(app.root), namespace };

		if (namespace !== undefined && !commandNames.some((name) => name.startsWith(`${namespace}:`))) {
			const [suggestion] = closest(
				namespace,
				commandNames.flatMap((name) => (name.includes(':') ? [name.split(':')[0] ?? ''] : [])),
			);

			throw new UsageError(
				`No commands in the ${escapeTerminal(namespace)} namespace.${suggestion ? ` Did you mean ${suggestion}?` : ''}`,
			);
		}

		console.log(
			json ? JSON.stringify(listData(contracts, listing), null, 2) : renderList(contracts, listing),
		);
	};

	const fail = (code: number): number => {
		if (exitProcess) {
			process.exit(code);
		}

		return code;
	};

	const known = (name: string) => Object.hasOwn(contracts, name);

	const missing = !known(command) ? command : helpTarget && !known(helpTarget) ? helpTarget : '';

	if (missing) {
		const definition = commandDefinition(missing);

		// The CLI's own commands are described anywhere, also where they cannot run.
		if (definition && (missing === helpTarget || parseCommandArguments(rest, definition).help)) {
			console.log(renderHelp(missing, definition));

			return 0;
		}

		console.error(
			definition ? unavailable(definition, app) : unknownCommand(missing, commandNames),
		);

		return fail(1);
	}

	let verbose = argv[0] === '--verbose';

	try {
		const contract = contracts[command] ?? contractOf(command);

		const parsed = parseCommandArguments(rest, contract);

		const { args, literalArgs, scriptArgs, help } = parsed;

		verbose ||= parsed.verbose;

		if (help) {
			console.log(renderHelp(command, contract));

			return 0;
		}

		validateCommandArguments(command, contract, args, literalArgs.length, process.env);

		if (command === 'help' && helpTarget !== undefined) {
			console.log(renderHelp(helpTarget, contracts[helpTarget] ?? contractOf(helpTarget)));

			return 0;
		}

		if (describesCommands(command)) {
			await list(
				args.find((arg) => !arg.startsWith('-') && command === 'list'),
				args.includes('--json'),
			);

			return 0;
		}

		const applicationCommand = Object.hasOwn(appCommands, command)
			? appCommands[command]
			: undefined;

		const input = applicationCommand
			? parseApplicationCommand(
					applicationCommand,
					literalArgs.length ? [...args, '--', ...literalArgs] : args,
				)
			: undefined;

		if (command !== 'dev' && !options.skipBoot && app.preload) {
			await import(pathToFileURL(app.preload).href);
		}

		const loadHandler = Object.hasOwn(registry, command) ? registry[command] : undefined;

		if (loadHandler) {
			const handler = await loadHandler();

			await handler(...args, ...literalArgs, ...scriptArgs);
		} else if (applicationCommand && input) {
			await runApplicationCommand(app, applicationCommand, input);
		}

		return typeof process.exitCode === 'number' ? process.exitCode : 0;
	} catch (error) {
		console.error(
			error instanceof UsageError
				? escapeTerminal(error.message)
				: verbose
					? presentVerbose(error)
					: presentError(error, { command, env: await commandEnvironment(command, argv) }),
		);

		return fail(1);
	}
}

async function runCli(options: RunCliOptions = {}): Promise<number> {
	try {
		return await executeCli(options);
	} catch (error) {
		const argv = options.argv ?? process.argv.slice(2);

		const command = argv.find((arg) => !arg.startsWith('-')) ?? 'help';

		console.error(
			argv.includes('--verbose')
				? presentVerbose(error)
				: presentError(error, { command, env: process.env }),
		);

		if (options.exitProcess ?? true) {
			process.exit(1);
		}

		return 1;
	}
}

export { runCli };
