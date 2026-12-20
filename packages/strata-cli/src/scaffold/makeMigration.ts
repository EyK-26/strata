import { join, relative, sep } from 'node:path';

import { renderTableMigration } from './renderTableMigration.ts';
import { scaffoldArguments, writeScaffoldFiles } from './scaffoldFile.ts';
import {
	assertUnreservedTableName,
	migrationDirectory,
	nextMigrationTimestamp,
	scaffoldChoices,
	tableCreationGuard,
	toKebabCase,
} from './utils.ts';

async function makeMigrationCommand(...args: string[]): Promise<void> {
	const parsed = scaffoldArguments('make:migration', args);

	if (!parsed) {
		return;
	}

	const [name] = parsed;

	const normalizedName = toKebabCase(name).replace(/-/g, '_');

	if (!normalizedName) {
		throw new Error('make:migration requires a valid migration name.');
	}

	const table = /^create_(.+)$/.exec(normalizedName)?.[1];

	if (table) {
		assertUnreservedTableName(table, 'make:migration');
	}

	const directory = migrationDirectory();

	const fileBaseName = `${nextMigrationTimestamp(directory)}_${normalizedName}`;

	const filePath = join(directory, `${fileBaseName}.ts`);

	const tenantKey =
		table && (await scaffoldChoices())?.tenancy === 'rls' ? `${table}_tenant_id_id_idx` : undefined;

	if ((table?.length ?? 0) > 63 || (tenantKey?.length ?? 0) > 63) {
		throw new Error('Migration identifiers must fit the PostgreSQL 63-byte limit.');
	}

	const content = table
		? renderTableMigration({
				name: fileBaseName,
				table,
				key: 'id',
				keyType: 'serial',
				timestamps: true,
				tenantKey,
			})
		: `import { defineMigration } from "@getstrata/core/database/migrations";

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
}

export { makeMigrationCommand };
