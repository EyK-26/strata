import type { StrataCommandMap } from '../types.ts';

import { SCAFFOLD_DEFINITIONS } from './definitions.ts';
import { makeControllerCommand } from './makeController.ts';
import { makeFactoryCommand } from './makeFactory.ts';
import { makeJobCommand } from './makeJob.ts';
import { makeListenerCommand } from './makeListener.ts';
import { makeMigrationCommand } from './makeMigration.ts';
import { makeModelCommand } from './makeModel.ts';
import { makeModuleCommand } from './makeModule.ts';
import { makePolicyCommand } from './makePolicy.ts';
import { makeRequestCommand } from './makeRequest.ts';
import { makeViewCommand } from './makeView.ts';
import {
	ensureDirectory,
	migrationDirectory,
	moduleDirectory,
	timestampForFilename,
	toCamelCase,
	toKebabCase,
	toPascalCase,
	webViewsDirectory,
} from './utils.ts';

const scaffoldCommands: StrataCommandMap = Object.fromEntries(
	SCAFFOLD_DEFINITIONS.map(({ name, handler }) => [name, handler]),
);

export {
	ensureDirectory,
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
