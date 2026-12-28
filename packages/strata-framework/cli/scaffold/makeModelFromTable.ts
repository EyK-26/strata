import { type ColumnDescription, describeTables } from '../databaseInspection.ts';
/** `make:model --from-table`: the model of a table that already exists. */
import { columnFieldType, isOwnerColumn, PLAIN_IDENTIFIER } from '../modelSchema.ts';
import { bootCommand } from '../projectCommands.ts';
import { resolveApp } from '../resolveApp.ts';
import type { CommandInput } from '../types.ts';
import { withApplication } from '../withApplication.ts';

import { escapeUnprintable } from './literals.ts';
import type { ModelEntry } from './renderFields.ts';
import { renderModel } from './renderModel.ts';
import { appRelativePath, writeScaffoldFile } from './scaffoldFile.ts';

const BOOKKEEPING = new Set(['workspace_id', 'created_at', 'updated_at', 'deleted_at']);

/** One line of catalog text, safe inside a `//` comment. */
const comment = (column: ColumnDescription) =>
	escapeUnprintable(
		`column ${JSON.stringify(column.name)} (${column.type}) has no model field for its ${PLAIN_IDENTIFIER.test(column.name) && column.name !== '__proto__' ? 'type' : 'name'}; not declared.`,
	);

async function readTable(table: string, environment: CommandInput['environment']) {
	const app = await resolveApp(process.cwd());

	return withApplication(
		() => bootCommand(app, environment),
		async (application) => {
			const [description] = await describeTables(application, [table]);

			if (!description) {
				throw new Error(
					`Table ${table} does not exist in the public schema. Run bun strata migrate first.`,
				);
			}

			if (!description.readable) {
				throw new Error(`The runtime role cannot read table ${table}.`);
			}

			return description;
		},
	);
}

async function makeModelFromTable(
	classParts: readonly string[],
	table: string,
	environment: CommandInput['environment'],
): Promise<void> {
	if (!PLAIN_IDENTIFIER.test(table)) {
		throw new Error('--from-table must name a table with a simple identifier.');
	}

	const description = await readTable(table, environment);

	const [key, composite] = description.primary_key ?? [];

	if (!key || composite) {
		throw new Error(`Table ${table} needs a single-column primary key to be a model.`);
	}

	const columns = description.columns ?? [];

	const unsupported: ColumnDescription[] = [];

	const entries: ModelEntry[] = [];

	for (const column of columns) {
		const type = columnFieldType(column);

		if (type) {
			entries.push({ name: column.name, type, nullable: column.nullable });
		} else {
			unsupported.push(column);
		}
	}

	if (!entries.some((entry) => entry.name === key)) {
		throw new Error(`The primary key ${key} of ${table} has a type a model cannot declare.`);
	}

	const className = classParts.join('');

	const segments = ['src', 'models', ...classParts.slice(0, -1), `${classParts.at(-1)}.ts`];

	const names = new Set(entries.map((entry) => entry.name));

	const content = renderModel({
		className,
		segments,
		table,
		key,
		entries,
		fillable: [],
		timestamps: names.has('created_at') && names.has('updated_at'),
		softDeletes: entries.some(
			(entry) => entry.name === 'deleted_at' && entry.type === 'timestamp' && entry.nullable,
		),
		comments: unsupported.map(comment),
	});

	const path = await writeScaffoldFile(segments, content, 'Model');

	console.log(`Created model: ${appRelativePath(path)}`);

	for (const column of unsupported) {
		console.log(`Not declared: ${comment(column)}`);
	}

	const owners = new Set(columns.filter(isOwnerColumn).map(({ name }) => name));

	const assignable = [...names].filter(
		(name) => name !== key && !BOOKKEEPING.has(name) && !owners.has(name),
	);

	if (assignable.length) {
		console.log(`$fillable is empty. Add the columns clients may set: ${assignable.join(', ')}.`);
	}
}

export { makeModelFromTable, readTable };
