import type { ScaffoldDefinition } from '../commandDefinitions.ts';

import { type TemplateCommand, templateMaker } from './makeApplication.ts';
import { makeControllerCommand } from './makeController.ts';
import { makeFactoryCommand } from './makeFactory.ts';
import { makeJobCommand } from './makeJob.ts';
import { makeLanguageCommand } from './makeLanguage.ts';
import { makeListenerCommand } from './makeListener.ts';
import { makeMigrationCommand } from './makeMigration.ts';
import { makeModelCommand } from './makeModel.ts';
import { makeModuleCommand } from './makeModule.ts';
import { makeObserverCommand } from './makeObserver.ts';
import { makePolicyCommand } from './makePolicy.ts';
import { makeRequestCommand } from './makeRequest.ts';
import { makeResourceCommand } from './makeResource.ts';
import { makeTaskCommand } from './makeTask.ts';
import { makeViewCommand } from './makeView.ts';

const GUIDE = 'commands.md';

function named(description: string) {
	return { name: 'Name', description };
}

const GROUPED = named('Class name; Group/Name nests it in a directory');

const FIELDS = {
	type: 'string',
	value: '<name:type,...>',
	description: 'Columns, such as name:string,price:decimal,author:belongsTo:User.',
} as const;

const ALLOW = {
	type: 'string',
	value: '<admins|users|owner>',
	description: 'Who the policy lets act: admins (default), every signed-in user, or the owner.',
} as const;

type TemplateDetails = Partial<Pick<ScaffoldDefinition, 'options' | 'examples'>>;

function fromTemplate(
	name: TemplateCommand,
	description: string,
	example: string,
	details: TemplateDetails = {},
): ScaffoldDefinition {
	return {
		name,
		description,
		arguments: [GROUPED],
		examples: [`bun strata ${name} ${example}`],
		guide: GUIDE,
		mode: 'scaffold',
		handler: templateMaker(name),
		...details,
	};
}

type Generator = Omit<ScaffoldDefinition, 'guide' | 'mode'>;

function generator(definition: Generator): ScaffoldDefinition {
	return { guide: GUIDE, mode: 'scaffold', ...definition };
}

/** The generators: each writes application files and is registered in every application. */
const SCAFFOLD_DEFINITIONS: readonly ScaffoldDefinition[] = [
	fromTemplate('make:seeder', 'Create a database seed function', 'ProductSeeder'),
	fromTemplate('make:middleware', 'Create an HTTP middleware', 'RequestTimer'),
	fromTemplate('make:event', 'Create a domain event', 'OrderPlaced'),
	fromTemplate('make:notification', 'Create a mail notification', 'InvoicePaid'),
	fromTemplate('make:mail', 'Create a Markdown mail builder', 'Welcome'),
	fromTemplate('make:provider', 'Create an application provider', 'Billing'),
	fromTemplate('make:command', 'Create a CLI command in src/commands', 'ReportDaily'),
	generator({
		name: 'make:resource',
		description: 'Create a JSON presenter, or a whole CRUD feature with --crud',
		arguments: [GROUPED],
		options: {
			crud: {
				type: 'boolean',
				description: 'Create the model, migration, controller, policy, routes and tests too.',
			},
			fields: FIELDS,
			allow: ALLOW,
			web: { type: 'boolean', description: 'Write web routes and pages too; implies --crud.' },
			parent: {
				type: 'string',
				description: 'With --crud, nest the resource under this existing model.',
			},
		},
		examples: [
			'bun strata make:resource Product',
			'bun strata make:resource Product --crud --fields name:string,price:decimal',
			'bun strata make:resource Project --web',
		],
		handler: async () => makeResourceCommand,
	}),
	fromTemplate('make:test', 'Create a feature or unit test', 'ProductTest', {
		options: { unit: { type: 'boolean', description: 'Write a unit test to tests/unit.' } },
	}),
	fromTemplate('make:rule', 'Create a validation rule', 'PostalCode'),
	fromTemplate('make:exception', 'Create an HTTP exception', 'OutOfStock'),
	generator({
		name: 'make:controller',
		description: 'Create a controller class, optionally with resource actions',
		arguments: [GROUPED],
		options: {
			resource: { type: 'boolean', description: 'Add the resource actions.' },
			model: {
				type: 'string',
				value: '<Name|Group/Name>',
				description: 'The model the resource actions read and write; needs --resource.',
			},
			field: {
				type: 'string',
				value: '<column>',
				default: 'name',
				description: 'The model column the actions write; needs --model.',
			},
			'key-type': {
				type: 'string',
				value: '<number|string>',
				description: 'The model’s key type; needs --model.',
			},
		},
		examples: [
			'bun strata make:controller Report',
			'bun strata make:controller Product --resource --model Product',
		],
		handler: async () => makeControllerCommand,
	}),
	generator({
		name: 'make:model',
		description: 'Create a model, optionally with its companion files',
		arguments: [GROUPED],
		options: {
			all: {
				type: 'boolean',
				short: 'a',
				description: 'Create a registered CRUD feature; takes only --fields.',
			},
			migration: { type: 'boolean', short: 'm', description: 'Also create the migration.' },
			factory: { type: 'boolean', short: 'f', description: 'Also create a factory.' },
			seeder: { type: 'boolean', short: 's', description: 'Also create a seeder.' },
			controller: { type: 'boolean', short: 'c', description: 'Also create a controller.' },
			resource: { type: 'boolean', description: 'Create a resource controller.' },
			fields: FIELDS,
			'from-table': {
				type: 'string',
				value: '<table>',
				description: 'Write the model of an existing table; takes no other option.',
			},
			table: { type: 'string', value: '<name>', description: 'The table name.' },
			'primary-key': {
				type: 'string',
				value: '<column>',
				default: 'id',
				description: 'The primary key column.',
			},
			'key-type': {
				type: 'string',
				value: '<number|string>',
				default: 'number',
				description: 'The primary key type; UUID keys use string.',
			},
		},
		examples: [
			'bun strata make:model Product -mf --fields name:string,stock:integer=0',
			'bun strata make:model Product -a',
			'bun strata make:model Invoice --from-table invoices',
		],
		notes: 'Short flags combine, as in -mfsc. Omit -m when reusing an existing migration.',
		handler: async () => makeModelCommand,
	}),
	generator({
		name: 'make:task',
		description: 'Create a scheduled task',
		arguments: [GROUPED],
		examples: ['bun strata make:task PruneReports'],
		handler: async () => makeTaskCommand,
	}),
	generator({
		name: 'make:language',
		description: 'Create a language file in src/lang',
		arguments: [{ name: 'tag', description: 'Language tag, such as de or pt-BR' }],
		examples: ['bun strata make:language de'],
		handler: async () => makeLanguageCommand,
	}),
	generator({
		name: 'make:view',
		capability: 'views',
		description: 'Create a server-rendered React page',
		arguments: [{ name: 'name', description: 'Page name; group/name[.tsx] nests it' }],
		examples: ['bun strata make:view reports/summary'],
		notes: 'Writes only the page, in resources/js/pages. Add the route yourself.',
		handler: async () => makeViewCommand,
	}),
	generator({
		name: 'make:module',
		description: 'Create a module with model, controller, routes and migration',
		arguments: [named('Module name')],
		options: {
			web: { type: 'boolean', description: 'Also create web routes and pages.' },
			rls: { type: 'boolean', description: 'Scope the table by workspace.' },
			fields: FIELDS,
			allow: ALLOW,
		},
		examples: ['bun strata make:module Invoice --web'],
		handler: async () => makeModuleCommand,
	}),
	generator({
		name: 'make:observer',
		description: 'Create a lifecycle observer of an existing model',
		arguments: [named('Model name; Group/Name for a nested model')],
		examples: ['bun strata make:observer Product'],
		handler: async () => makeObserverCommand,
	}),
	generator({
		name: 'make:policy',
		description: 'Create a policy class',
		arguments: [GROUPED],
		examples: ['bun strata make:policy Product'],
		handler: async () => makePolicyCommand,
	}),
	generator({
		name: 'make:job',
		description: 'Create a queue job',
		arguments: [GROUPED],
		examples: ['bun strata make:job SendInvoice'],
		handler: async () => makeJobCommand,
	}),
	generator({
		name: 'make:listener',
		description: 'Create an event listener',
		arguments: [named('Listener name')],
		options: {
			event: {
				type: 'string',
				value: '<dotted.event>',
				required: true,
				description: 'The event it listens to.',
			},
			durable: { type: 'boolean', description: 'Deliver through the outbox.' },
		},
		examples: ['bun strata make:listener SendReceipt --event order.placed --durable'],
		handler: async () => makeListenerCommand,
	}),
	generator({
		name: 'make:request',
		description: 'Create a FormRequest class',
		arguments: [GROUPED],
		examples: ['bun strata make:request StoreProductRequest'],
		handler: async () => makeRequestCommand,
	}),
	generator({
		name: 'make:factory',
		description: 'Create a typed model factory',
		arguments: [named('Model name')],
		examples: ['bun strata make:factory Product'],
		handler: async () => makeFactoryCommand,
	}),
	generator({
		name: 'make:migration',
		description: 'Create a timestamped migration',
		arguments: [{ name: 'name', description: 'Such as create_products_table' }],
		options: { fields: FIELDS },
		examples: ['bun strata make:migration create_products_table --fields name:string'],
		handler: async () => makeMigrationCommand,
	}),
];

export { SCAFFOLD_DEFINITIONS };
