import { pluralize } from '@getstrata/core/database/inflection';

import { seederScaffold } from './makeApplication';
import { controllerScaffold } from './makeController';
import { factoryScaffold } from './makeFactory';
import { renderTableMigration } from './renderTableMigration';
import { scaffoldNameParts, writeScaffoldFiles } from './scaffoldFile';
import {
	assertUnreservedTableName,
	migrationDirectory,
	nextMigrationTimestamp,
	scaffoldChoices,
	tableCreationGuard,
	toKebabCase,
	toPascalCase,
} from './utils';

function modelIdentifier(value: string, option: string): string {
	if (
		!/^[A-Za-z_][A-Za-z0-9_]*$/.test(value) ||
		['__proto__', 'prototype', 'constructor'].includes(value)
	) {
		throw new Error(`${option} must be a simple identifier.`);
	}

	return value;
}

const shortFlags = new Map([
	['m', 'migration'],
	['f', 'factory'],
	['s', 'seeder'],
	['c', 'controller'],
]);

function modelOptions(args: string[]) {
	const options = new Map<string, string>();

	for (const arg of args) {
		const flags = /^-[mfsc]+$/.test(arg)
			? [...arg.slice(1)].map((flag) => `--${shortFlags.get(flag)}`)
			: [arg];

		for (const flag of flags) {
			const match =
				/^--(?:(table|primary-key|key-type)=(.*)|(migration|factory|seeder|controller|resource))$/.exec(
					flag,
				);

			const name = match?.[1] ?? match?.[3];

			if (!name || options.has(name)) {
				throw new Error(`Unsupported or duplicate make:model option: ${arg}. Use --help.`);
			}

			options.set(name, match?.[2] ?? '');
		}
	}

	return options;
}

function migrationScaffold(
	table: string,
	key: string,
	keyType: string,
	tenancy?: string,
	command = 'make:model --migration',
) {
	if (tenancy !== undefined && tenancy !== 'none' && tenancy !== 'rls') {
		throw new Error(
			`${command} does not implement ${tenancy} tenancy. Use make:migration to define the schema explicitly.`,
		);
	}

	const rls = tenancy === 'rls';

	const index = `${table}_tenant_id_${key}_idx`;

	if (table.length > 63 || key.length > 63 || (rls && index.length > 63)) {
		throw new Error('Migration identifiers must fit the PostgreSQL 63-byte limit.');
	}

	if (rls && (key === 'tenant_id' || table !== table.toLowerCase())) {
		throw new Error(
			'RLS migrations require a lowercase table and a primary key distinct from tenant_id.',
		);
	}

	const migrationName = `${nextMigrationTimestamp(migrationDirectory())}_create_${table}`;

	return {
		validate: tableCreationGuard(table, migrationName),
		segments: ['src', 'db', 'migrations', `${migrationName}.ts`],
		content: renderTableMigration({
			name: migrationName,
			nameColumn: key !== 'name',
			timestamps: true,
			table,
			key,
			keyType: keyType === 'string' ? 'text' : 'serial',
			...(rls ? { tenantKey: index } : {}),
		}),
		label: 'Migration',
	};
}

/** Only a paired migration guarantees a writable display column and the key strategy. */
function modelSeeder(name: string, model: string, segments: string[], stringKey?: string) {
	const file = seederScaffold(name);

	const path = '../'.repeat(file.segments.length - 2) + segments.slice(1).join('/');

	const fn = file.segments.at(-1)?.slice(0, -3);

	const values = stringKey ? `, { ${stringKey}: crypto.randomUUID() }` : '';

	return {
		...file,
		content: `import { DB } from "@getstrata/core/database/model";
import type { DatabaseSession, TransactionSession } from "@getstrata/core/database/session";
import { ${model} } from "${path}";

export async function ${fn}(selected: DatabaseSession | TransactionSession): Promise<void> {
  // Replace the example name with a unique business key for your own data.
  await DB.run(selected, () => ${model}.firstOrCreate({ name: "${model} example" }${values}));
}
`,
	};
}

function defaultModelTable(parts: string[]): string {
	return pluralize(parts.map(toKebabCase).join('_').replaceAll('-', '_'));
}

function assertModelName(parts: string[], command: string): void {
	if (['index', 'register'].includes((parts.at(-1) ?? '').toLowerCase())) {
		throw new Error(`${command} name is reserved for model discovery orchestration.`);
	}
}

function modelScaffold(
	classParts: string[],
	table: string,
	key: string,
	keyType: 'number' | 'string',
	{ migration, resource, rls }: { migration: boolean; resource: boolean; rls: boolean },
) {
	const name = classParts.join('');

	const tenantField = rls ? '\n    tenant_id: field.number(),' : '';

	const attributes = [
		...((migration || resource) && key !== 'name' ? ['name: field.string(),'] : []),
		...(migration ? ['created_at: field.timestamp(),', 'updated_at: field.timestamp(),'] : []),
	];

	const fillable = [
		...(keyType === 'string' ? [key] : []),
		...((migration || resource) && key !== 'name' ? ['name'] : []),
	]
		.map((name) => JSON.stringify(name))
		.join(', ');

	const content = `import { defineModel, field } from "@getstrata/core/database/model";

export class ${name} extends defineModel({
  table: "${table}",${key === 'id' ? '' : `\n  primaryKey: "${key}",`}
  fields: {
    ${key}: field.${keyType}(),${tenantField}${attributes.map((line) => `\n    ${line}`).join('')}
  },
}) {
  static $fillable = [${fillable}] as const;
  static $timestamps = ${migration};
}
`;

	const segments = ['src', 'models', ...classParts.slice(0, -1), `${classParts.at(-1)}.ts`];

	return { segments, content, label: 'Model', name };
}

function modelFactory(
	classParts: string[],
	key: string,
	keyType: 'string' | 'number',
	rls: boolean,
	migration: boolean,
	resource: boolean,
) {
	const className = classParts.join('');

	const values = [
		...(keyType === 'string' ? [`${key}: crypto.randomUUID()`] : []),
		...(rls ? ['tenant_id: tenantId'] : []),
		...((migration || resource) && key !== 'name' ? [`name: "${className} example"`] : []),
		...(migration
			? ['created_at: new Date().toISOString()', 'updated_at: new Date().toISOString()']
			: []),
	];

	return factoryScaffold(classParts, undefined, {
		values,
		rls,
		...(keyType === 'number' && { generatedKey: key }),
	});
}

async function makeModelCommand(...args: string[]): Promise<void> {
	if (args.includes('--help') || args.includes('-h')) {
		console.log(
			'Usage: bun strata make:model <Name|Group/Name> [--table=name] [--primary-key=id] [--key-type=number|string] [-mfsc] [--resource]',
		);
		console.log('Creates a model class in src/models; add fields and $fillable values as needed.');
		console.log(
			'-a --all creates a registered CRUD feature. -m --migration, -f --factory, -s --seeder, -c --controller. Combine as -mfsc.',
		);
		console.log(
			'--resource creates a resource controller. Omit -m when reusing an existing migration or running make:migration separately.',
		);

		return;
	}

	const names = args.filter((value) => !value.startsWith('-'));

	if (names.length > 1) {
		throw new Error('make:model accepts one model name.');
	}

	const parts = scaffoldNameParts(names[0], 'make:model');

	if (args.includes('-a') || args.includes('--all')) {
		if (args.length !== 2) {
			throw new Error('Use -a or --all alone with the model name for registered CRUD.');
		}

		const { makeResourceCommand } = await import('./makeResource');

		return makeResourceCommand(parts.join('/'), '--crud');
	}

	const options = modelOptions(args.filter((value) => value.startsWith('-')));

	assertModelName(parts, 'make:model');

	const classParts = parts.map(toPascalCase);

	const className = classParts.join('');

	const key = modelIdentifier(options.get('primary-key') ?? 'id', '--primary-key');

	const table = modelIdentifier(options.get('table') ?? defaultModelTable(parts), '--table');

	assertUnreservedTableName(table, 'make:model');

	const keyType = options.get('key-type') ?? 'number';

	if (keyType !== 'number' && keyType !== 'string') {
		throw new Error('--key-type must be number or string; UUID model keys use string.');
	}

	const resource = options.has('resource');

	if (resource && key === 'name') {
		throw new Error('Resource controllers require a primary key distinct from name.');
	}

	const migration = options.has('migration');

	const choices = await scaffoldChoices();

	const rls = choices?.tenancy === 'rls';

	if ((migration && ['created_at', 'updated_at'].includes(key)) || (rls && key === 'tenant_id')) {
		throw new Error(
			'Choose a model key distinct from generated timestamps and the RLS tenant key.',
		);
	}

	const model = modelScaffold(classParts, table, key, keyType, { migration, resource, rls });

	const { segments } = model;

	const files = [{ segments, content: model.content, label: model.label }];

	const pairedMigration = migration
		? migrationScaffold(table, key, keyType, choices?.tenancy)
		: undefined;

	if (pairedMigration) {
		files.push(pairedMigration);
	}

	if (options.has('factory')) {
		files.push(modelFactory(classParts, key, keyType, rls, migration, resource));
	}

	const name = parts.join('/');

	if (options.has('seeder')) {
		const seeder =
			migration && key !== 'name'
				? modelSeeder(name, className, segments, keyType === 'string' ? key : undefined)
				: seederScaffold(name);

		files.push(seeder);
	}

	if (options.has('controller') || resource) {
		files.push(
			controllerScaffold(name, resource, {
				segments,
				name: className,
				key,
				stringKey: keyType === 'string',
				field: 'name',
				rls,
			}),
		);
	}

	await writeScaffoldFiles(files, pairedMigration?.validate);

	for (const file of files) {
		console.log(`Created ${file.label.toLowerCase()}: ${file.segments.join('/')}`);
	}

	if (options.has('seeder')) {
		console.log(
			'Import the seeder in src/db/seed.ts and call it with the selected session in the seed transaction.',
		);
	}

	console.log(
		'Add the exported class to src/models/register.ts modelDefinitions (passed to defineApp({ models })).',
	);
	console.log(
		migration
			? 'Review the generated schema before bun strata migrate.'
			: `For a new table without a migration, run bun strata make:migration create_${table} and define the schema before migrating.`,
	);
}

export {
	modelFactory,
	modelSeeder,
	assertModelName,
	defaultModelTable,
	makeModelCommand,
	migrationScaffold,
	modelScaffold,
};
