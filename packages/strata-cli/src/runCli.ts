import { pathToFileURL } from 'node:url';

import packageJson from '../package.json' with { type: 'json' };

import {
	parseCommandArguments,
	printCommandHelp,
	validateCommandArguments,
} from './commandArguments.ts';
import { devCommand } from './commands/dev.ts';
import { printHelp } from './commands/help.ts';
import { migrateCommand, migrateFreshCommand } from './commands/migrate.ts';
import { runCommand } from './commands/run.ts';
import { secretsCheckCommand } from './commands/secretsCheck.ts';
import { startCommand } from './commands/start.ts';
import { loadAppCommands, resolveApp } from './resolveApp.ts';
import { scaffoldCommands } from './scaffold/index.ts';
import type { RunCliOptions, StrataAppConfig, StrataCommandMap } from './types.ts';

const HELP_FLAGS = new Set(['--help', '-h']);

function builtinCommands(app: StrataAppConfig): StrataCommandMap {
	const commands: StrataCommandMap = {
		dev:
			async () =>
			async (...args: string[]) => {
				await devCommand(app, args);
			},
		start:
			async () =>
			async (...args: string[]) => {
				await startCommand(app, args);
			},
		run:
			async () =>
			async (...args: string[]) => {
				await runCommand(app, args);
			},
		'secrets:check': async () => async () => {
			await secretsCheckCommand(Object.freeze({ ...process.env }));
		},
	};

	if (app.migrate) {
		commands.migrate =
			async () =>
			async (...args: string[]) => {
				await migrateCommand(app, args);
			};
	}

	if (app.fresh) {
		commands['migrate:fresh'] =
			async () =>
			async (...args: string[]) => {
				await migrateFreshCommand(app, args);
			};
	}

	for (const [name, path, exported] of [
		['migrate:status', app.migrateStatus, 'status'],
		['migrate:rollback', app.rollback, 'rollback'],
	] as const) {
		if (path) {
			commands[name] =
				async () =>
				async (...args: string[]) => {
					if (args.some((arg) => name !== 'migrate:rollback' || arg !== '--force')) {
						throw new Error(
							`${name} takes no arguments${name === 'migrate:rollback' ? ' other than --force' : ''}.`,
						);
					}

					const entry = await import(pathToFileURL(path).href);

					if (typeof entry[exported] !== 'function') {
						throw new Error(`${path} must export ${exported}().`);
					}

					// The arguments were validated against this environment: --force is confirmed.
					const environment = Object.freeze({ ...process.env });

					try {
						await (exported === 'rollback'
							? entry.rollback(environment, { force: args.includes('--force') })
							: entry[exported](environment));
					} finally {
						if (typeof entry.close === 'function') {
							await entry.close();
						}
					}
				};
		}
	}

	return commands;
}

async function executeCli(options: RunCliOptions = {}): Promise<number> {
	const exitProcess = options.exitProcess ?? true;

	const argv = options.argv ?? process.argv.slice(2);

	if (argv.length === 1 && argv[0] === '--version') {
		console.log(`${packageJson.name} ${packageJson.version}`);

		return 0;
	}

	const app = await resolveApp(options.cwd ?? process.cwd());

	const appCommands = options.commands ?? (await loadAppCommands(app));

	const registry: StrataCommandMap = {
		...builtinCommands(app),
		...(app.application ? (await import('./applicationCommands')).applicationCommands(app) : {}),
		...scaffoldCommands,
		...appCommands,
	};

	const commandNames = [...new Set(['help', ...Object.keys(registry)])];

	const contracts = options.contracts;

	registry.help = async () => async () => {
		printHelp(commandNames, contracts);
	};

	const commandIndex = argv.findIndex((arg) => arg !== '--verbose');

	const requested = argv[commandIndex] ?? 'help';

	const command = HELP_FLAGS.has(requested) ? 'help' : requested;

	const { args, literalArgs, scriptArgs, help, verbose } = parseCommandArguments(
		command,
		commandIndex < 0 ? [] : argv.slice(commandIndex + 1),
		contracts,
	);

	const loadHandler = Object.hasOwn(registry, command) ? registry[command] : undefined;

	const fail = (code: number): number => {
		if (exitProcess) {
			process.exit(code);
		}

		return code;
	};

	if (!loadHandler) {
		console.error(`Unknown command: ${command}`);
		printHelp(commandNames, contracts);

		return fail(1);
	}

	try {
		if (help) {
			if (command === 'help') {
				printHelp(commandNames, contracts);
			} else {
				printCommandHelp(command, contracts);
			}

			return 0;
		}

		validateCommandArguments(command, args, literalArgs.length, process.env, contracts);

		if (command !== 'help' && !options.skipBoot && app.preload) {
			await import(pathToFileURL(app.preload).href);
		}

		const handler = await loadHandler();

		await handler(...args, ...literalArgs, ...scriptArgs);

		return typeof process.exitCode === 'number' ? process.exitCode : 0;
	} catch (error) {
		console.error(
			verbose || argv[0] === '--verbose'
				? error
				: error instanceof Error
					? `${error.message}${error.cause === undefined ? '' : `\n${VERBOSE_HINT}`}`
					: String(error),
		);

		return fail(1);
	}
}

const VERBOSE_HINT = 'Run the command again with --verbose to print the underlying error.';

async function runCli(options: RunCliOptions = {}): Promise<number> {
	try {
		return await executeCli(options);
	} catch (error) {
		const verbose = (options.argv ?? process.argv.slice(2)).includes('--verbose');

		console.error(verbose ? error : error instanceof Error ? error.message : String(error));

		if (options.exitProcess ?? true) {
			process.exit(1);
		}

		return 1;
	}
}

export { runCli };
