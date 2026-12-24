import { pluralize } from '@getstrata/core/database/inflection';

import { type FieldSpec, NAME_FIELD, parseFields, takeOption } from './fields.ts';
import { printInverseRelations } from './inverseRelations.ts';
import { seederScaffold } from './makeApplication';
import { controllerScaffold } from './makeController';
import { factoryScaffold } from './makeFactory';
import { resolveFields } from './relations.ts';
import { factoryValue, isRequestField, type ModelEntry, modelEntry } from './renderFields.ts';
import { renderModel } from './renderModel.ts';
import { readKey } from './renderResourceTest.ts';
import { renderTableMigration } from './renderTableMigration';
import { scaffoldNameParts, writeScaffoldFiles } from './scaffoldFile';
import {
	assertUnreservedTableName,
	migrationDirectory,
	nextMigrationTimestamp,
	scaffoldChoices,
	tableCreationGuard,
	toCamelCase,
	toKebabCase,
	toPascalCase,
} from './utils';

const USAGE =
	'<Name|Group/Name> [--fields=name:type,...] [--from-table <table>] [--table=name] [--primary-key=id] [--key-type=number|string] [-mfsc] [--resource]';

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

interface MigrationColumns {
	readonly fields?: readonly FieldSpec[];
	readonly command?: string;
}

function migrationScaffold(
	table: string,
	key: string,
	keyType: string,
	tenancy?: string,
	{ fields, command = 'make:model --migration' }: MigrationColumns = {},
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
			fields: fields ?? (key !== 'name' ? [NAME_FIELD] : []),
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
function modelSeeder(
	name: string,
	model: string,
	segments: string[],
	stringKey?: string,
	fields?: readonly FieldSpec[],
) {
	const file = seederScaffold(name);

	const root = '../'.repeat(file.segments.length - 2);

	const path = root + segments.slice(1).join('/');

	const fn = file.segments.at(-1)?.slice(0, -3);

	const values = stringKey ? `, { ${stringKey}: crypto.randomUUID() }` : '';

	const imports = [`import { ${model} } from "${path}";`];

	const lines: string[] = [];

	if (!fields) {
		lines.push(
			`  // Replace the example name with a unique business key for your own data.`,
			`  await DB.run(selected, () => ${model}.firstOrCreate({ name: "${model} example" }${values}));`,
		);
	} else {
		const record = stringKey ? [`${stringKey}: crypto.randomUUID()`] : [];

		const parents: string[] = [];

		for (const spec of fields) {
			const related = spec.relation?.related;

			if (!related) {
				record.push(`${spec.name}: ${factoryValue(spec, model)}`);
				continue;
			}

			if (spec.nullable) {
				record.push(`${spec.name}: null`);
				continue;
			}

			const variable = toCamelCase(spec.relation?.method ?? related.className);

			const relatedPath = `${root}${related.file.slice(related.file.lastIndexOf('/src/') + 5)}`;

			imports.push(`import { ${related.className} } from "${relatedPath}";`);
			parents.push(
				`    const ${variable} = await ${related.className}.query().first();

    if (!${variable}) {
      throw new Error("Seed a ${related.className} before seeding a ${model}.");
    }
`,
			);
			record.push(`${spec.name}: ${variable}${readKey(related.key)}`);
		}

		lines.push(
			`  // Seeds one example into an empty table. Replace it with your own data.`,
			`  await DB.run(selected, async () => {`,
			`    if ((await ${model}.count()) > 0) {`,
			`      return;`,
			`    }`,
			``,
			...parents,
			`    await ${model}.create({}, {`,
			...record.map((entry) => `      ${entry},`),
			`    });`,
			`  });`,
		);
	}

	return {
		...file,
		content: `import { DB } from "@getstrata/core/database/model";
import type { DatabaseSession, TransactionSession } from "@getstrata/core/database/session";
${imports.join('\n')}

export async function ${fn}(selected: DatabaseSession | TransactionSession): Promise<void> {
${lines.join('\n')}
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

const modelSegments = (classParts: readonly string[]) => [
	'src',
	'models',
	...classParts.slice(0, -1),
	`${classParts.at(-1)}.ts`,
];

function modelScaffold(
	classParts: string[],
	table: string,
	key: string,
	keyType: 'number' | 'string',
	{
		migration,
		resource,
		rls,
		fields,
	}: { migration: boolean; resource: boolean; rls: boolean; fields?: readonly FieldSpec[] },
) {
	const name = classParts.join('');

	const segments = modelSegments(classParts);

	// Declared fields describe the whole table, so its timestamps come with them.
	const timestamps = migration || fields !== undefined;

	const declared = fields ?? ((migration || resource) && key !== 'name' ? [NAME_FIELD] : []);

	const entries: ModelEntry[] = [
		{ name: key, type: keyType, nullable: false },
		...(rls ? [{ name: 'tenant_id', type: 'number' as const, nullable: false }] : []),
		...declared.map(modelEntry),
		...(timestamps
			? ['created_at', 'updated_at'].map((column) => ({
					name: column,
					type: 'timestamp' as const,
					nullable: false,
				}))
			: []),
	];

	const content = renderModel({
		className: name,
		segments,
		table,
		key,
		entries,
		fields: declared,
		timestamps,
		fillable: [
			...(keyType === 'string' ? [key] : []),
			...declared.filter(isRequestField).map((spec) => spec.name),
		],
	});

	return { segments, content, label: 'Model', name };
}

function modelFactory(
	classParts: string[],
	key: string,
	keyType: 'string' | 'number',
	rls: boolean,
	migration: boolean,
	resource: boolean,
	fields?: readonly FieldSpec[],
) {
	const className = classParts.join('');

	const declared = fields ?? ((migration || resource) && key !== 'name' ? [NAME_FIELD] : []);

	const parameters: {
		name: string;
		type: 'number' | 'string';
		column: string;
		model: string;
	}[] = [];

	const values = [
		...(keyType === 'string' ? [`${key}: crypto.randomUUID()`] : []),
		...(rls ? ['tenant_id: tenantId'] : []),
		...declared.map((spec) => {
			const { relation } = spec;

			if (!relation || spec.nullable) {
				return `${spec.name}: ${factoryValue(spec, className)}`;
			}

			const parameter = `${relation.method}Id`;

			parameters.push({
				name: parameter,
				type: relation.related.keyType,
				column: spec.name,
				model: relation.related.className,
			});

			return `${spec.name}: ${parameter}`;
		}),
		...(migration || fields
			? ['created_at: new Date().toISOString()', 'updated_at: new Date().toISOString()']
			: []),
	];

	return factoryScaffold(classParts, undefined, {
		values,
		rls,
		parameters,
		generatedKey: keyType === 'number' ? key : undefined,
	});
}

function printHelp(): void {
	console.log(`Usage: bun strata make:model ${USAGE}`);
	console.log('Creates a model class in src/models; add fields and $fillable values as needed.');
	console.log(
		'-a --all creates a registered CRUD feature. -m --migration, -f --factory, -s --seeder, -c --controller. Combine as -mfsc.',
	);
	console.log(
		'--resource creates a resource controller. Omit -m when reusing an existing migration or running make:migration separately.',
	);
	console.log(
		'--fields declares columns, for example name:string,stock:integer=0,published_at:timestamp?,sku:string:unique,shop:belongsTo,author:belongsTo:User.',
	);
	console.log('--from-table writes the model of an existing table and takes no other option.');
}

async function makeModelCommand(...input: string[]): Promise<void> {
	if (input.includes('--help') || input.includes('-h')) {
		printHelp();

		return;
	}

	const { value: fieldList, rest: withoutFields } = takeOption(input, '--fields');

	const { value: fromTable, rest: args } = takeOption(withoutFields, '--from-table');

	const names = args.filter((value) => !value.startsWith('-'));

	if (names.length > 1) {
		throw new Error('make:model accepts one model name.');
	}

	const parts = scaffoldNameParts(names[0], 'make:model');

	if (fromTable !== undefined) {
		if (args.length !== 1 || fieldList !== undefined) {
			throw new Error('--from-table takes the model name only; the table supplies the rest.');
		}

		assertModelName(parts, 'make:model');

		const { makeModelFromTable } = await import('./makeModelFromTable.ts');

		return makeModelFromTable(parts.map(toPascalCase), fromTable);
	}

	if (args.includes('-a') || args.includes('--all')) {
		if (args.length !== 2) {
			throw new Error(
				'Use -a or --all alone with the model name; --fields is the one option it takes.',
			);
		}

		const { makeResourceCommand } = await import('./makeResource');

		return makeResourceCommand(
			parts.join('/'),
			'--crud',
			...(fieldList === undefined ? [] : [`--fields=${fieldList}`]),
		);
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

	if (resource && fieldList !== undefined) {
		throw new Error(
			'--resource writes a controller for one name field. Use make:model -a with --fields for a controller over every field.',
		);
	}

	const migration = options.has('migration');

	const choices = await scaffoldChoices();

	const rls = choices?.tenancy === 'rls';

	const fields =
		fieldList === undefined
			? undefined
			: await resolveFields(parseFields(fieldList, key), {
					self: {
						className,
						segments: modelSegments(classParts),
						table,
						key,
						keyType,
						tenant: rls,
					},
				});

	if ((migration && ['created_at', 'updated_at'].includes(key)) || (rls && key === 'tenant_id')) {
		throw new Error(
			'Choose a model key distinct from generated timestamps and the RLS tenant key.',
		);
	}

	const model = modelScaffold(classParts, table, key, keyType, {
		migration,
		resource,
		rls,
		fields,
	});

	const { segments } = model;

	const files = [{ segments, content: model.content, label: model.label }];

	const pairedMigration = migration
		? migrationScaffold(table, key, keyType, choices?.tenancy, { fields })
		: undefined;

	if (pairedMigration) {
		files.push(pairedMigration);
	}

	if (options.has('factory')) {
		files.push(modelFactory(classParts, key, keyType, rls, migration, resource, fields));
	}

	const name = parts.join('/');

	if (options.has('seeder')) {
		const seeder =
			migration && (fields || key !== 'name')
				? modelSeeder(name, className, segments, keyType === 'string' ? key : undefined, fields)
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

	printInverseRelations(className, segments, fields);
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
	modelSegments,
};
