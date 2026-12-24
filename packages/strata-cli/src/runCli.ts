import { pathToFileURL } from 'node:url';

import packageJson from '../package.json' with { type: 'json' };

import {
	parseCommandArguments,
	printCommandHelp,
	validateCommandArguments,
} from './commandArguments.ts';
import { cliCommands, commandDefinition, scaffoldHandlers } from './commandDefinitions.ts';
import { printHelp } from './commands/help.ts';
import { presentError, presentVerbose } from './presentError.ts';
import {
	parseApplicationCommand,
	printApplicationCommandHelp,
	runApplicationCommand,
	validateProjectCommand,
} from './projectCommands.ts';
import { loadAppCommands, resolveApp } from './resolveApp.ts';
import type {
	ApplicationCommandMap,
	RunCliOptions,
	StrataAppConfig,
	StrataCommandMap,
} from './types.ts';

const HELP_FLAGS = new Set(['--help', '-h']);

// Built-ins are independent of project commands. Only listing commands, invoking
// an application command or allocating a new name needs the project registry.
async function commandsFor(
	app: StrataAppConfig,
	command: string,
	argv: readonly string[],
): Promise<ApplicationCommandMap> {
	if (
		commandDefinition(command) &&
		command !== 'help' &&
		(command !== 'make:command' || argv.some((arg) => HELP_FLAGS.has(arg)))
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

			const command = appCommands[name];

			if (!command) {
				throw new Error(`Missing application command definition for "${name}".`);
			}

			validateProjectCommand(name, command);
		}

		return appCommands;
	} catch (error) {
		if (command !== 'help') {
			throw error;
		}

		console.error('Application commands unavailable. Showing built-ins only.');
		console.error(error instanceof Error ? error.message : String(error));

		return {};
	}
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

	const requested = argv[commandIndex] ?? 'help';

	const command = HELP_FLAGS.has(requested) ? 'help' : requested;

	const app = await resolveApp(options.cwd ?? process.cwd());

	const appCommands = options.commands ? {} : await commandsFor(app, command, argv);

	const contracts = Object.fromEntries([
		...Object.entries(options.contracts ?? {}),
		...Object.entries(appCommands).map(([name, { description }]) => [name, { description }]),
	]);

	if (!options.allowBuiltinOverrides) {
		const conflict = [...Object.keys(options.commands ?? {}), ...Object.keys(contracts)]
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

	const commandNames = ['help', ...Object.keys(registry), ...Object.keys(appCommands)];

	registry.help = async () => async () => {
		printHelp(commandNames, contracts);
	};

	const applicationCommand = Object.hasOwn(appCommands, command) ? appCommands[command] : undefined;

	const { args, literalArgs, scriptArgs, help, verbose } = parseCommandArguments(
		command,
		commandIndex < 0 ? [] : argv.slice(commandIndex + 1),
		applicationCommand
			? { [command]: { description: applicationCommand.description, literalPositionals: true } }
			: contracts,
	);

	const loadHandler = Object.hasOwn(registry, command) ? registry[command] : undefined;

	const listsCommands = commandDefinition(command)?.mode === 'help';

	const fail = (code: number): number => {
		if (exitProcess) {
			process.exit(code);
		}

		return code;
	};

	if (!loadHandler && !applicationCommand) {
		console.error(`Unknown command: ${command}`);
		printHelp(commandNames, contracts);

		return fail(1);
	}

	try {
		if (help) {
			if (listsCommands) {
				printHelp(commandNames, contracts);
			} else if (applicationCommand) {
				printApplicationCommandHelp(command, applicationCommand);
			} else {
				printCommandHelp(command, contracts);
			}

			return 0;
		}

		const input = applicationCommand
			? parseApplicationCommand(
					command,
					applicationCommand,
					literalArgs.length ? [...args, '--', ...literalArgs] : args,
				)
			: undefined;

		if (!applicationCommand) {
			validateCommandArguments(command, args, literalArgs.length, process.env, contracts);
		}

		if (!listsCommands && command !== 'dev' && !options.skipBoot && app.preload) {
			await import(pathToFileURL(app.preload).href);
		}

		if (loadHandler) {
			const handler = await loadHandler();

			await handler(...args, ...literalArgs, ...scriptArgs);
		} else if (applicationCommand && input) {
			await runApplicationCommand(app, applicationCommand, input);
		}

		return typeof process.exitCode === 'number' ? process.exitCode : 0;
	} catch (error) {
		console.error(
			verbose || argv[0] === '--verbose'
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
