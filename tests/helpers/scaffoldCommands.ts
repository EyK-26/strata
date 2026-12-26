import { SCAFFOLD_DEFINITIONS } from '#cli/scaffold/definitions';
import { makeControllerCommand } from '#cli/scaffold/makeController';
import { makeFactoryCommand } from '#cli/scaffold/makeFactory';
import { makeJobCommand } from '#cli/scaffold/makeJob';
import { makeListenerCommand } from '#cli/scaffold/makeListener';
import { makeMigrationCommand } from '#cli/scaffold/makeMigration';
import { makeModelCommand } from '#cli/scaffold/makeModel';
import { makeModuleCommand } from '#cli/scaffold/makeModule';
import { makePolicyCommand } from '#cli/scaffold/makePolicy';
import { makeRequestCommand } from '#cli/scaffold/makeRequest';
import { makeViewCommand } from '#cli/scaffold/makeView';
import {
	migrationDirectory,
	moduleDirectory,
	timestampForFilename,
	toCamelCase,
	toKebabCase,
	toPascalCase,
	webViewsDirectory,
} from '#cli/scaffold/utils';
import type { StrataCommandMap } from '#cli/types';

const scaffoldCommands: StrataCommandMap = Object.fromEntries(
	SCAFFOLD_DEFINITIONS.map(({ name, handler }) => [name, handler]),
);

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
	makeViewCommand,
	migrationDirectory,
	moduleDirectory,
	scaffoldCommands,
	timestampForFilename,
	toCamelCase,
	toKebabCase,
	toPascalCase,
	webViewsDirectory,
};
