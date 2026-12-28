/** Runs a command of the CLI as `bun strata` does: its line read by its definition. */
import { parseCommandLine } from '#cli/commandArguments';
import { COMMAND_DEFINITIONS, commandDefinition } from '#cli/commandDefinitions';
import type { CommandInput, StrataAppConfig } from '#cli/types';

/** The command `name` on `argv`, with `environment` as the one it was started in. */
async function runInEnvironment(
	app: StrataAppConfig,
	name: string,
	argv: readonly string[],
	environment: CommandInput['environment'],
): Promise<void> {
	const run = await commandDefinition(name)?.load?.();

	if (!run) {
		throw new Error(`${name} is not a command that runs`);
	}

	await run(app, commandInput(name, argv, environment));
}

function runCommandLine(
	app: StrataAppConfig,
	name: string,
	...argv: readonly string[]
): Promise<void> {
	return runInEnvironment(app, name, argv, Object.freeze({ ...process.env }));
}

/** The commands of the CLI in `app` by name, each as a function of its command line. */
function loadedCommands(
	app: StrataAppConfig,
): Readonly<Record<string, () => Promise<(...argv: string[]) => Promise<void>>>> {
	return Object.fromEntries(
		COMMAND_DEFINITIONS.map(({ name }) => [
			name,
			async () =>
				(...argv: string[]) =>
					runCommandLine(app, name, ...argv),
		]),
	);
}

/** What a command line reads to, for a test that calls one command's `run` itself. */
function commandInput(
	name: string,
	argv: readonly string[] = [],
	environment: CommandInput['environment'] = Object.freeze({ ...process.env }),
): CommandInput {
	const definition = commandDefinition(name);

	if (!definition) {
		throw new Error(`${name} is not defined`);
	}

	const { args, rest, options } = parseCommandLine(name, definition, argv);

	return { args, rest, options, environment };
}

export { commandInput, loadedCommands, runCommandLine, runInEnvironment };
