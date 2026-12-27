import { join, relative, sep } from 'node:path';

import { modelColumns, modelTable } from '#core/database/model';

import { findModelSources } from '../modelFiles.ts';

import { declaredFields, takeOption } from './declaredFields.ts';
import type { FieldSpec } from './fields.ts';
import { printInverseRelations } from './inverseRelations.ts';
import { renderAlterMigration, renderTableMigration } from './renderTableMigration.ts';
import { scaffoldArguments, writeScaffoldFiles } from './scaffoldFile.ts';
import { tableDeclaration } from './tableDeclarations.ts';
import {
	assertUnreservedTableName,
	migrationDirectory,
	nextMigrationTimestamp,
	scaffoldChoices,
	tableCreationGuard,
	toKebabCase,
} from './utils.ts';

/** The table and operation a migration name states, as Laravel reads them. */
function migrationTarget(name: string) {
	const created = /^create_(.+?)(_table)?$/.exec(name)?.[1];

	if (created) {
		return { table: created, operation: 'create' } as const;
	}

	// The column names may contain "to" or "from": the table follows the last one.
	const added = /^add_.+_to_(.+?)(?:_table)?$/.exec(name)?.[1];

	if (added) {
		return { table: added, operation: 'add' } as const;
	}

	const dropped = /^(?:remove|drop)_.+_from_(.+?)(?:_table)?$/.exec(name)?.[1];

	return dropped ? ({ table: dropped, operation: 'drop' } as const) : undefined;
}

async function modelOfTable(table: string) {
	return (await findModelSources()).find(({ model }) => modelTable(model).name === table);
}

/** A required column has no value for the rows the table already holds. */
function warnAboutRequired(name: string, fields: readonly FieldSpec[]): void {
	for (const spec of fields) {
		if (spec.nullable || spec.default !== undefined) {
			continue;
		}

		const shape = spec.values?.join(',') ?? (spec.precision && `${spec.precision},${spec.scale}`);

		const column = spec.relation
			? `${spec.relation.method}:belongsTo`
			: `${spec.name}:${spec.type}${shape ? `(${shape})` : ''}`;

		const owner = spec.owner ? ': the rows the table already holds then have no owner' : '';

		const fix = spec.relation
			? `make it nullable (${column}?)${owner}`
			: `give it a default (${column}=value) or make it nullable (${column}?)`;

		console.warn(
			`Warning: ${name} adds the required column ${spec.name} without a default, so it fails on a table that holds rows. To fix it, ${fix}.`,
		);
	}
}

/**
 * Whether an existing table has a `tenant_id`: its model or its migrations say, and without a
 * model the app's mode does. A model need not list the column.
 */
async function tenantTable(table: string): Promise<boolean> {
	if ((await scaffoldChoices())?.tenancy !== 'rls') {
		return false;
	}

	const source = await modelOfTable(table);

	return (
		!source ||
		'tenant_id' in modelColumns(source.model) ||
		(await tableDeclaration(table, 'id')).tenantColumn === 'tenant_id'
	);
}

async function makeMigrationCommand(...input: string[]): Promise<void> {
	const { value: fieldList, rest: args } = takeOption(input, '--fields');

	const parsed = scaffoldArguments('make:migration', args);

	const [name] = parsed;

	const normalizedName = toKebabCase(name).replace(/-/g, '_');

	const target = migrationTarget(normalizedName);

	// Without --fields only a create migration has anything to write.
	const table = target?.operation === 'create' ? target.table : undefined;

	if (fieldList !== undefined && !target) {
		throw new Error(
			'--fields needs a name that states the table: create_products_table, add_price_to_products or remove_price_from_products.',
		);
	}

	if (table) {
		assertUnreservedTableName(table, 'make:migration');
	}

	const directory = migrationDirectory();

	const fileBaseName = `${nextMigrationTimestamp(directory)}_${normalizedName}`;

	const filePath = join(directory, `${fileBaseName}.ts`);

	if ((table?.length ?? 0) > 63) {
		throw new Error('Migration identifiers must fit the PostgreSQL 63-byte limit.');
	}

	const fields = fieldList === undefined ? undefined : await declaredFields(fieldList);

	const alter = fields && target && target.operation !== 'create' ? target : undefined;

	if (alter && (alter.table.length > 63 || !/^[a-z_][a-z0-9_]*$/.test(alter.table))) {
		throw new Error(`Invalid table name in ${normalizedName}.`);
	}

	const content = alter
		? renderAlterMigration({
				name: fileBaseName,
				table: alter.table,
				operation: alter.operation === 'drop' ? 'drop' : 'add',
				fields: fields ?? [],
				tenant: await tenantTable(alter.table),
			})
		: table
			? renderTableMigration({
					fields,
					name: fileBaseName,
					table,
					key: 'id',
					keyType: 'serial',
					timestamps: true,
					tenant: (await scaffoldChoices())?.tenancy === 'rls',
				})
			: `import { defineMigration } from "@getstrata/framework/database";

export default defineMigration({
  name: "${fileBaseName}",

  up(_schema) {
    // Use schema.table("your_table", table => table.string("label").nullable()).
    throw new Error("Implement the migration up step before applying it.");
  },

  down(_schema) {
    // Reverse the up step, for example schema.table("your_table", table => table.dropColumn("label")).
    throw new Error("Implement the migration down step before rolling it back.");
  },
});
`;

	const segments = relative(process.cwd(), filePath).split(sep);

	await writeScaffoldFiles(
		[{ segments, content, label: 'Migration' }],
		table ? tableCreationGuard(table, fileBaseName) : undefined,
	);
	console.log(`Created migration: ${segments.join('/')}`);

	if (alter?.operation === 'add') {
		warnAboutRequired(fileBaseName, fields ?? []);

		const source = await modelOfTable(alter.table);

		if (source) {
			const segments = relative(process.cwd(), source.file).split(sep);

			printInverseRelations(source.className, segments, fields, { existing: true });
		}
	}
}

export { makeMigrationCommand };
