/**
 * The fields of a model that exists, for `make:resource --crud`: what the model declares, and what
 * its table says about each column. The model file is read and never written.
 */
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { filterMassAssignable } from '#core/database/modelAttributes';
import {
	isModelClass,
	modelColumns,
	modelEncryptedColumns,
	modelTable,
} from '#core/database/modelAuthoring';

import type { ColumnDescription } from '../databaseInspection.ts';
import { findModelSources } from '../modelFiles.ts';
import { columnSpec, compareColumns, modelShape } from '../modelSchema.ts';
import type { CommandInput } from '../types.ts';

import type { FieldSpec, ParsedField } from './fields.ts';
import { readTable } from './makeModelFromTable.ts';
import { resolveFields } from './relations.ts';

/** The columns the framework maintains: no field of a request or a response. */
const BOOKKEEPING = ['workspace_id', 'created_at', 'updated_at', 'deleted_at'];

interface ExistingModel {
	readonly table: string;
	/** The columns of the resource: every field but the key, the lookups and the bookkeeping. */
	readonly fields: readonly FieldSpec[];
	/** The bookkeeping columns the model declares. */
	readonly bookkeeping: readonly string[];
	/** Columns a factory or a seeder leaves to PostgreSQL: it computes them or has their default. */
	readonly unwritten: readonly string[];
	readonly softDeletes: boolean;
}

async function modelClass(className: string, segments: readonly string[]) {
	const path = join(process.cwd(), ...segments);

	const exports: Record<string, unknown> = await import(pathToFileURL(path).href);

	const model = exports[className];

	if (!isModelClass(model)) {
		throw new Error(`${segments.join('/')} must export a model class named ${className}.`);
	}

	return model;
}

/** Which columns a request may set, and which a response may show. */
function exposure(model: object, columns: readonly string[]) {
	const declared = (name: string): readonly string[] | undefined => Reflect.get(model, name);

	const [fillable, guarded] = [declared('$fillable'), Reflect.get(model, '$guarded')];

	const assignable =
		fillable === undefined && guarded === undefined
			? {}
			: filterMassAssignable(
					fillable,
					guarded,
					Object.fromEntries(columns.map((column) => [column, true])),
				);

	const hidden = declared('$hidden') ?? [];

	const visible = declared('$visible') ?? [];

	return {
		assignable: (column: string) => Object.hasOwn(assignable, column),
		hidden: (column: string) =>
			hidden.includes(column) || (visible.length > 0 && !visible.includes(column)),
	};
}

/** The reference the column makes, as `--fields` would name it. */
async function referencing(column: ColumnDescription, references: string): Promise<ParsedField> {
	const relation = /^(.+)_id$/.exec(column.name)?.[1];

	const target = (await findModelSources()).find(
		({ model }) => modelTable(model).name === references,
	);

	if (!relation || !target) {
		throw new Error(
			target
				? `Column ${column.name} references ${references}: make:resource reads a reference from a column named <relation>_id.`
				: `Column ${column.name} references ${references}, which no model declares. Create it first: bun strata make:model <Name> --from-table ${references}.`,
		);
	}

	return {
		...columnSpec(column),
		belongsTo: relation,
		target: target.className,
	};
}

async function existingModel(
	className: string,
	segments: readonly string[],
	{ workspaces, environment }: Pick<CommandInput, 'environment'> & { readonly workspaces: boolean },
): Promise<ExistingModel> {
	const model = await modelClass(className, segments);

	const { name: table, primaryKey, softDeletes } = modelTable(model);

	const declared = modelColumns(model);

	if (table === 'users') {
		throw new Error(`${className} is the account model, whose resource the framework serves.`);
	}

	if (primaryKey !== 'id' || declared.id?.type !== 'number') {
		throw new Error(`make:resource --crud needs ${className} to have a numeric key named id.`);
	}

	const description = await readTable(table, environment);

	const columns = new Map((description.columns ?? []).map((column) => [column.name, column]));

	if (workspaces && !(description.rls && columns.has('workspace_id'))) {
		throw new Error(
			`Table ${table} is not workspace-isolated: make:resource writes a resource of workspace records. Create the table with createWorkspaceTable, or write the resource yourself.`,
		);
	}

	const drift = compareColumns(modelShape(model), [...columns.values()], description).filter(
		({ problem, field = '' }) => {
			const column = columns.get(field);

			// A column the model leaves out matters when a new record cannot do without it.
			return problem !== 'missing-field' || !(column?.nullable || column?.hasDefault);
		},
	);

	if (drift.length) {
		throw new Error(
			`${className} and table ${table} disagree: ${drift.map(({ message }) => message).join(', ')}. Run bun strata model:sync ${className} first.`,
		);
	}

	const encrypted = modelEncryptedColumns(model) ?? {};

	const lookups = new Set(Object.values(encrypted).flatMap((column) => column.lookup ?? []));

	const names = Object.keys(declared).filter(
		(name) => name !== 'id' && !lookups.has(name) && !BOOKKEEPING.includes(name),
	);

	const { assignable, hidden } = exposure(model, names);

	const unwritten: string[] = [];

	const fields: ParsedField[] = [];

	for (const [name, field] of Object.entries(declared)) {
		// Every field has its column: a model without one was refused above.
		const column = columns.get(name);

		if (!column || !names.includes(name)) {
			continue;
		}

		const spec = columnSpec(column);

		const type = Object.hasOwn(encrypted, name)
			? 'encrypted'
			: field.type === 'string' && spec.type === 'timestamp'
				? 'text'
				: spec.type;

		const settable = assignable(name) && !hidden(name) && !column.generated;

		// `text` also stands for every type the generators have no rule and no value for.
		const opaque = type === 'text' && !['text', 'citext'].includes(column.base);

		if (column.generated || (opaque && column.hasDefault)) {
			unwritten.push(name);
		}

		if (settable && opaque) {
			throw new Error(
				`make:resource cannot validate ${name} (${column.type}). Leave it out of $fillable and set it in your own code.`,
			);
		}

		// An account reference of a request or of the owner: the other references are plain values.
		const related =
			column.references && (settable || spec.owner)
				? await referencing(column, column.references)
				: undefined;

		fields.push({
			...(related ?? spec),
			type,
			...(column.hasDefault ? { hasDefault: true } : {}),
			...(column.generated || (!settable && !spec.owner) ? { readOnly: true } : {}),
			...(hidden(name) ? { hidden: true } : {}),
		});
	}

	const resolved = await resolveFields(fields, {
		self: {
			className,
			segments,
			table,
			key: 'id',
			keyType: 'number',
			workspace: workspaces,
		},
	});

	const unsettable = resolved.find(
		(spec) =>
			!spec.nullable &&
			!spec.hasDefault &&
			!spec.owner &&
			(spec.readOnly || spec.hidden) &&
			// PostgreSQL computes it.
			!unwritten.includes(spec.name),
	);

	if (unsettable) {
		throw new Error(
			unsettable.hidden
				? `${unsettable.name} is required, but static $hidden of ${className} keeps it out of requests: give the column a default.`
				: `${unsettable.name} is required, but no request sets it: list it in static $fillable of ${className}, or give the column a default.`,
		);
	}

	if (!resolved.some((spec) => !spec.owner && !spec.readOnly && !spec.hidden)) {
		throw new Error(
			`make:resource --crud needs a column a request may set: list it in static $fillable of ${segments.join('/')}.`,
		);
	}

	return {
		table,
		fields: resolved,
		bookkeeping: BOOKKEEPING.filter((name) => Object.hasOwn(declared, name)),
		unwritten,
		softDeletes: Boolean(softDeletes),
	};
}

export type { ExistingModel };
export { existingModel };
