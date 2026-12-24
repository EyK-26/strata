import type { ScaffoldDefinition } from '../commandDefinitions.ts';

import { type TemplateCommand, templateMaker } from './makeApplication.ts';
import { makeControllerCommand } from './makeController.ts';
import { makeFactoryCommand } from './makeFactory.ts';
import { makeJobCommand } from './makeJob.ts';
import { makeListenerCommand } from './makeListener.ts';
import { makeMigrationCommand } from './makeMigration.ts';
import { makeModelCommand } from './makeModel.ts';
import { makeModuleCommand } from './makeModule.ts';
import { makePolicyCommand } from './makePolicy.ts';
import { makeRequestCommand } from './makeRequest.ts';
import { makeResourceCommand } from './makeResource.ts';
import { makeTaskCommand } from './makeTask.ts';
import { makeViewCommand } from './makeView.ts';

const NAME = { usage: '<Name>', maxPositionals: 1 } as const;

function fromTemplate(name: TemplateCommand, description: string): ScaffoldDefinition {
	return { name, description, ...NAME, mode: 'scaffold', handler: templateMaker(name) };
}

/** The generators: each writes application files and is registered in every application. */
const SCAFFOLD_DEFINITIONS: readonly ScaffoldDefinition[] = [
	fromTemplate('make:seeder', 'Database seed function in src/db/seeders'),
	fromTemplate('make:middleware', 'HTTP middleware in src/http/middleware'),
	fromTemplate('make:event', 'Domain event in src/events'),
	fromTemplate('make:notification', 'Mail notification in src/notifications'),
	fromTemplate('make:mail', 'Markdown mail builder in src/mail'),
	fromTemplate('make:provider', 'Application provider in src/providers'),
	fromTemplate('make:command', 'CLI command in src/cli/commands'),
	{
		name: 'make:resource',
		description: 'JSON presenter, or complete model-backed API resource with --crud',
		...NAME,
		usage: '<Name|Group/Name> [--crud [--register] [--fields=name:type,...]]',
		flags: ['--crud', '--register'],
		values: ['--fields'],
		inline: ['--fields'],
		mode: 'scaffold',
		handler: async () => makeResourceCommand,
	},
	{
		...fromTemplate('make:test', 'Feature test in tests/feature or --unit for tests/unit'),
		usage: '<Name> [--unit]',
		flags: ['--unit'],
	},
	fromTemplate('make:rule', 'Validation rule in src/rules'),
	fromTemplate('make:exception', 'HTTP exception in src/exceptions'),
	fromTemplate('make:observer', 'Model lifecycle observer in src/observers'),
	{
		name: 'make:controller',
		description:
			'Controller class in src/http/controllers with optional model-backed resource actions',
		...NAME,
		usage:
			'<Name> [--resource [--model <Name|Group/Name> [--field <column>] [--key-type <number|string>]]]',
		flags: ['--resource'],
		values: ['--model', '--field', '--key-type'],
		inline: ['--model', '--field', '--key-type'],
		mode: 'scaffold',
		handler: async () => makeControllerCommand,
	},
	{
		name: 'make:model',
		description: 'Model class in src/models with optional -mfsc and --resource',
		...NAME,
		usage:
			'<Name|Group/Name> [--fields=name:type,...] [--from-table <table>] [--table=name] [--primary-key=id] [--key-type=number|string] [-mfsc] [--resource]\n-a --all creates a registered CRUD feature. -m --migration, -f --factory, -s --seeder, -c --controller. Combine as -mfsc.',
		flags: ['-a', '--all', '--migration', '--factory', '--seeder', '--controller', '--resource'],
		values: ['--fields', '--from-table'],
		inline: ['--table', '--primary-key', '--key-type', '--fields', '--from-table'],
		shortFlags: 'mfsc',
		mode: 'scaffold',
		handler: async () => makeModelCommand,
	},
	{
		name: 'make:task',
		description: 'Scheduled application task in src/schedule',
		...NAME,
		mode: 'scaffold',
		handler: async () => makeTaskCommand,
	},
	{
		name: 'make:view',
		capability: 'views',
		description: 'Create a server-rendered React page',
		...NAME,
		usage: '<name|group/name[.tsx]>',
		mode: 'scaffold',
		handler: async () => makeViewCommand,
	},
	{
		name: 'make:module',
		description: 'Optional domain grouping with model, controller, routes and table migration',
		...NAME,
		usage: '<Name> [--with-web|--web] [--rls] [--fields=name:type,...]',
		flags: ['--with-web', '--web', '--rls'],
		values: ['--fields'],
		inline: ['--fields'],
		mode: 'scaffold',
		handler: async () => makeModuleCommand,
	},
	{
		name: 'make:policy',
		description: 'Policy class in src/policies',
		...NAME,
		mode: 'scaffold',
		handler: async () => makePolicyCommand,
	},
	{
		name: 'make:job',
		description: 'Create a discoverable queue job in src/jobs',
		...NAME,
		mode: 'scaffold',
		handler: async () => makeJobCommand,
	},
	{
		name: 'make:listener',
		description: 'Create an event listener. Use --durable for outbox delivery.',
		usage: '<Name> --event <dotted.event> [--durable]',
		flags: ['--durable'],
		values: ['--event'],
		inline: ['--event'],
		maxPositionals: 1,
		mode: 'scaffold',
		handler: async () => makeListenerCommand,
	},
	{
		name: 'make:request',
		description: 'FormRequest class in src/http/requests',
		...NAME,
		mode: 'scaffold',
		handler: async () => makeRequestCommand,
	},
	{
		name: 'make:factory',
		description: 'Typed factory scaffold; supply record defaults and invocation-owned persistence',
		...NAME,
		mode: 'scaffold',
		handler: async () => makeFactoryCommand,
	},
	{
		name: 'make:migration',
		description: 'Create a timestamped migration with up/down methods',
		...NAME,
		usage: '<name> [--fields=name:type,...]',
		values: ['--fields'],
		inline: ['--fields'],
		mode: 'scaffold',
		handler: async () => makeMigrationCommand,
	},
];

export { SCAFFOLD_DEFINITIONS };
