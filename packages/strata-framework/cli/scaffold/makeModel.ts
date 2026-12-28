import { pluralize } from '#core/database/inflection';

import type { CommandInput, StrataAppConfig } from '../types.ts';

import { declaredFields } from './declaredFields.ts';
import { type FieldSpec, NAME_FIELD } from './fields.ts';
import { printInverseRelations } from './inverseRelations.ts';
import { seederScaffold } from './makeApplication';
import { factoryScaffold } from './makeFactory';
import { factoryValue, isRequestField, type ModelEntry, modelEntry } from './renderFields.ts';
import { renderModel } from './renderModel.ts';
import { readKey } from './renderResourceTest.ts';
import { renderTableMigration } from './renderTableMigration';
import { scaffoldNameParts, writeScaffoldFiles } from './scaffoldFile';
import {
	migrationDirectory,
	nextMigrationTimestamp,
	scaffoldChoices,
	tableCreationGuard,
	toCamelCase,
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

function migrationScaffold(
	table: string,
	key: string,
	keyType: string,
	workspaces = false,
	{ fields }: { readonly fields?: readonly FieldSpec[] } = {},
) {
	if (table.length > 63 || key.length > 63) {
		throw new Error('Migration identifiers must fit the PostgreSQL 63-byte limit.');
	}

	if (workspaces && (key === 'workspace_id' || table !== table.toLowerCase())) {
		throw new Error(
			'With workspaces, a model needs a lowercase table and a primary key other than workspace_id.',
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
			workspace: workspaces,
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
			`  await ${model}.firstOrCreate({ name: "${model} example" }${values});`,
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
				`  const ${variable} = await ${related.className}.query().first();

  if (!${variable}) {
    throw new Error("Seed a ${related.className} before seeding a ${model}.");
  }
`,
			);
			record.push(`${spec.name}: ${variable}${readKey(related.key)}`);
		}

		lines.push(
			`  // Seeds one example into an empty table. Replace it with your own data.`,
			`  if ((await ${model}.count()) > 0) {`,
			`    return;`,
			`  }`,
			``,
			...parents,
			`  await ${model}.create({}, {`,
			...record.map((entry) => `    ${entry},`),
			`  });`,
		);
	}

	return {
		...file,
		content: `import type { SeedContext } from "@getstrata/framework/application";
${imports.join('\n')}

export default async function ${fn}(_context: SeedContext): Promise<void> {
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
		workspaces,
		fields,
	}: { migration: boolean; workspaces: boolean; fields?: readonly FieldSpec[] },
) {
	const name = classParts.join('');

	const segments = modelSegments(classParts);

	// Declared fields describe the whole table, so its timestamps come with them.
	const timestamps = migration || fields !== undefined;

	const declared = fields ?? (migration && key !== 'name' ? [NAME_FIELD] : []);

	const entries: ModelEntry[] = [
		{ name: key, type: keyType, nullable: false },
		...(workspaces ? [{ name: 'workspace_id', type: 'number' as const, nullable: false }] : []),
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
	workspaces: boolean,
	migration: boolean,
	fields?: readonly FieldSpec[],
	/** For a model that exists: the bookkeeping columns it declares and those no write names. */
	existing?: { readonly bookkeeping: readonly string[]; readonly unwritten: readonly string[] },
) {
	const className = classParts.join('');

	const declared = fields ?? (migration && key !== 'name' ? [NAME_FIELD] : []);

	const parameters: {
		name: string;
		type: 'number' | 'string';
		column: string;
		model: string;
	}[] = [];

	const values = [
		...(keyType === 'string' ? [`${key}: crypto.randomUUID()`] : []),
		...(workspaces ? ['workspace_id: workspaceId'] : []),
		...declared
			.filter((spec) => !existing?.unwritten.includes(spec.name))
			.map((spec) => {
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
		...(existing
			? existing.bookkeeping
					.filter((column) => column !== 'workspace_id')
					.map((column) => `${column}: ${column === 'deleted_at' ? 'null' : 'new Date()'}`)
			: migration || fields
				? ['created_at: new Date()', 'updated_at: new Date()']
				: []),
	];

	return factoryScaffold(classParts, {
		values,
		workspaces,
		parameters,
		generatedKey: keyType === 'number' ? key : undefined,
		unwritten: existing?.unwritten,
	});
}

async function run(app: StrataAppConfig, input: CommandInput): Promise<void> {
	const { options } = input;

	const value = (name: string) => (options[name] === undefined ? undefined : String(options[name]));

	const fieldList = value('fields');

	const fromTable = value('from-table');

	const parts = scaffoldNameParts(input.args.Name, 'make:model');

	const others = Object.keys(options).filter((name) => name !== 'fields');

	if (fromTable !== undefined) {
		if (others.length > 1 || fieldList !== undefined) {
			throw new Error('--from-table takes the model name only; the table supplies the rest.');
		}

		assertModelName(parts, 'make:model');

		const { makeModelFromTable } = await import('./makeModelFromTable.ts');

		return makeModelFromTable(parts.map(toPascalCase), fromTable, input.environment);
	}

	if (options.all) {
		if (others.length > 1) {
			throw new Error(
				'Use -a or --all alone with the model name; --fields is the one option it takes.',
			);
		}

		const { run: makeResource } = await import('./makeResource.ts');

		return makeResource(app, { ...input, options: { crud: true, fields: fieldList } });
	}

	assertModelName(parts, 'make:model');

	const classParts = parts.map(toPascalCase);

	const className = classParts.join('');

	const key = modelIdentifier(value('primary-key') ?? 'id', '--primary-key');

	const table = modelIdentifier(value('table') ?? defaultModelTable(parts), '--table');

	// The definition offers these two alone.
	const keyType = options['key-type'] === 'string' ? 'string' : 'number';

	const migration = options.migration === true;

	const choices = await scaffoldChoices();

	const workspaces = choices?.workspaces === true;

	const fields =
		fieldList === undefined
			? undefined
			: await declaredFields(fieldList, {
					className,
					segments: modelSegments(classParts),
					table,
					key,
					keyType,
					workspace: workspaces,
				});

	if (
		(migration && ['created_at', 'updated_at'].includes(key)) ||
		(workspaces && key === 'workspace_id')
	) {
		throw new Error(
			'Choose a model key distinct from the generated timestamps and the workspace key.',
		);
	}

	const model = modelScaffold(classParts, table, key, keyType, { migration, workspaces, fields });

	const { segments } = model;

	const files = [{ segments, content: model.content, label: model.label }];

	const pairedMigration = migration
		? migrationScaffold(table, key, keyType, workspaces, { fields })
		: undefined;

	if (pairedMigration) {
		files.push(pairedMigration);
	}

	if (options.factory) {
		files.push(modelFactory(classParts, key, keyType, workspaces, migration, fields));
	}

	const name = parts.join('/');

	if (options.seeder) {
		const seeder =
			migration && (fields || key !== 'name')
				? modelSeeder(name, className, segments, keyType === 'string' ? key : undefined, fields)
				: seederScaffold(name);

		files.push(seeder);
	}

	await writeScaffoldFiles(files, pairedMigration?.validate);

	for (const file of files) {
		console.log(`Created ${file.label.toLowerCase()}: ${file.segments.join('/')}`);
	}

	if (options.seeder) {
		console.log('Import the seeder in src/db/seed.ts and call it with the seed context.');
	}

	printInverseRelations(className, segments, fields);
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
	run,
	migrationScaffold,
	modelScaffold,
	modelSegments,
};
