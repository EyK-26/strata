import type { CommandDefinition } from '../types.ts';

import type { TemplateCommand } from './makeApplication.ts';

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
	choices: ['admins', 'users', 'owner'],
	description: 'Who the policy lets act: admins (default), every signed-in user, or the owner.',
} as const;

type TemplateDetails = Partial<Pick<CommandDefinition, 'options' | 'examples'>>;

function fromTemplate(
	name: TemplateCommand,
	description: string,
	example: string,
	details: TemplateDetails = {},
): CommandDefinition {
	return {
		name,
		description,
		arguments: [GROUPED],
		examples: [`bun strata ${name} ${example}`],
		guide: GUIDE,
		load: async () => (await import('./makeApplication.ts')).templateCommand(name),
		...details,
	};
}

function generator(definition: Omit<CommandDefinition, 'guide'>): CommandDefinition {
	return { guide: GUIDE, ...definition };
}

/** The generators: each writes application files and is registered in every application. */
const SCAFFOLD_DEFINITIONS: readonly CommandDefinition[] = [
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
		load: async () => (await import('./makeResource.ts')).run,
	}),
	fromTemplate('make:test', 'Create a feature or unit test', 'ProductTest', {
		options: { unit: { type: 'boolean', description: 'Write a unit test to tests/unit.' } },
	}),
	fromTemplate('make:rule', 'Create a validation rule', 'PostalCode'),
	fromTemplate('make:exception', 'Create an HTTP exception', 'OutOfStock'),
	generator({
		name: 'make:controller',
		description: 'Create a controller class, optionally with empty resource actions',
		arguments: [GROUPED],
		options: {
			resource: { type: 'boolean', description: 'Add the resource actions.' },
		},
		examples: ['bun strata make:controller Report'],
		load: async () => (await import('./makeController.ts')).run,
	}),
	generator({
		name: 'make:model',
		description: 'Create a model, optionally with its companion files',
		arguments: [GROUPED],
		options: {
			all: {
				type: 'boolean',
				short: 'a',
				description: 'The same as make:resource --crud; takes only --fields.',
			},
			migration: { type: 'boolean', short: 'm', description: 'Also create the migration.' },
			factory: { type: 'boolean', short: 'f', description: 'Also create a factory.' },
			seeder: { type: 'boolean', short: 's', description: 'Also create a seeder.' },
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
				description: 'The primary key column (default: id).',
			},
			'key-type': {
				type: 'string',
				value: '<number|string>',
				choices: ['number', 'string'],
				description: 'The primary key type; UUID keys use string (default: number).',
			},
		},
		examples: [
			'bun strata make:model Product -mf --fields name:string,stock:integer=0',
			'bun strata make:model Product -a',
			'bun strata make:model Invoice --from-table invoices',
		],
		notes: 'Short flags combine, as in -mfs. Omit -m when reusing an existing migration.',
		load: async () => (await import('./makeModel.ts')).run,
	}),
	generator({
		name: 'make:task',
		description: 'Create a scheduled task',
		arguments: [GROUPED],
		examples: ['bun strata make:task PruneReports'],
		load: async () => (await import('./makeTask.ts')).run,
	}),
	generator({
		name: 'make:language',
		description: 'Create a language file in src/lang',
		arguments: [{ name: 'tag', description: 'Language tag, such as de or pt-BR' }],
		examples: ['bun strata make:language de'],
		load: async () => (await import('./makeLanguage.ts')).run,
	}),
	generator({
		name: 'make:view',
		capability: 'views',
		description: 'Create a server-rendered React page',
		arguments: [{ name: 'name', description: 'Page name; group/name[.tsx] nests it' }],
		examples: ['bun strata make:view reports/summary'],
		notes: 'Writes only the page, in resources/js/pages. Add the route yourself.',
		load: async () => (await import('./makeView.ts')).run,
	}),
	generator({
		name: 'make:module',
		description: 'Create a module to declare routes and services in',
		arguments: [named('Module name')],
		examples: ['bun strata make:module Billing'],
		load: async () => (await import('./makeModule.ts')).run,
	}),
	generator({
		name: 'make:observer',
		description: 'Create a lifecycle observer of an existing model',
		arguments: [named('Model name; Group/Name for a nested model')],
		examples: ['bun strata make:observer Product'],
		load: async () => (await import('./makeObserver.ts')).run,
	}),
	generator({
		name: 'make:policy',
		description: 'Create a policy class',
		arguments: [GROUPED],
		examples: ['bun strata make:policy Product'],
		load: async () => (await import('./makePolicy.ts')).run,
	}),
	generator({
		name: 'make:job',
		description: 'Create a queue job',
		arguments: [GROUPED],
		examples: ['bun strata make:job SendInvoice'],
		load: async () => (await import('./makeJob.ts')).run,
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
		load: async () => (await import('./makeListener.ts')).run,
	}),
	generator({
		name: 'make:request',
		description: 'Create a FormRequest class',
		arguments: [GROUPED],
		examples: ['bun strata make:request StoreProductRequest'],
		load: async () => (await import('./makeRequest.ts')).run,
	}),
	generator({
		name: 'make:factory',
		description: 'Create a typed model factory',
		arguments: [named('Model name')],
		examples: ['bun strata make:factory Product'],
		load: async () => (await import('./makeFactory.ts')).run,
	}),
	generator({
		name: 'make:migration',
		description: 'Create a timestamped migration',
		arguments: [{ name: 'name', description: 'Such as create_products_table' }],
		options: { fields: FIELDS },
		examples: ['bun strata make:migration create_products_table --fields name:string'],
		load: async () => (await import('./makeMigration.ts')).run,
	}),
];

export { SCAFFOLD_DEFINITIONS };
