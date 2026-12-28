import { SCAFFOLD_DEFINITIONS } from '#cli/scaffold/definitions';
import {
	migrationDirectory,
	timestampForFilename,
	toCamelCase,
	toKebabCase,
	toPascalCase,
} from '#cli/scaffold/utils';

import { runCommandLine } from './commandLine';

/** One generator, run in the working directory. */
const generator =
	(name: string) =>
	(...argv: readonly string[]): Promise<void> =>
		runCommandLine({ root: process.cwd() }, name, ...argv);

const makeControllerCommand = generator('make:controller');

const makeFactoryCommand = generator('make:factory');

const makeJobCommand = generator('make:job');

const makeListenerCommand = generator('make:listener');

const makeMigrationCommand = generator('make:migration');

const makeModelCommand = generator('make:model');

const makeModuleCommand = generator('make:module');

const makePolicyCommand = generator('make:policy');

const makeRequestCommand = generator('make:request');

const makeResourceCommand = generator('make:resource');

/** Every generator by name, each loaded as the CLI loads it. */
const scaffoldCommands: Readonly<
	Record<string, () => Promise<(...argv: readonly string[]) => Promise<void>>>
> = Object.fromEntries(SCAFFOLD_DEFINITIONS.map(({ name }) => [name, async () => generator(name)]));

export {
	makeControllerCommand,
	makeFactoryCommand,
	makeJobCommand,
	makeListenerCommand,
	makeMigrationCommand,
	makeModelCommand,
	makeModuleCommand,
	makePolicyCommand,
	makeRequestCommand,
	makeResourceCommand,
	migrationDirectory,
	timestampForFilename,
	toCamelCase,
	toKebabCase,
	toPascalCase,
	scaffoldCommands,
};
