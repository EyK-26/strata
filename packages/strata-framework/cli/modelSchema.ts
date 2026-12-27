/** Registered models compared with their tables. */
import type { CommandBootstrappedApp } from '#bootstrap/application';
import { modelColumns, type ModelFieldType, modelTable } from '#core/database/modelAuthoring';

import {
	type ColumnDescription,
	describeTables,
	type TableDescription,
} from './databaseInspection.ts';
import { COLUMN_TYPES, FIELD_TYPES, type FieldSpec } from './scaffold/fields.ts';
import { escapeUnprintable } from './scaffold/literals.ts';
import { fieldSource } from './scaffold/renderFields.ts';

type RegisteredModel = CommandBootstrappedApp['models'][number];

interface ModelField {
	readonly name: string;
	/** Absent for a model declared over table metadata, which names its columns only. */
	readonly type?: ModelFieldType;
	readonly nullable?: boolean;
	/** A `$casts` entry converts this column, so its field type need not match it. */
	readonly cast?: string;
}

interface ModelShape {
	readonly name: string;
	readonly table: string;
	readonly primaryKey: string;
	readonly fields: readonly ModelField[];
	/** `$databaseColumns`: columns the database writes, which the model leaves undeclared. */
	readonly databaseColumns?: readonly string[];
}

type DriftProblem =
	| 'missing-table'
	| 'unreadable-table'
	| 'missing-field'
	| 'missing-column'
	| 'type'
	| 'nullability';

interface Drift {
	readonly model: string;
	readonly table: string;
	readonly problem: DriftProblem;
	readonly field?: string;
	/** What the column is, as the field that would declare it. */
	readonly expected?: { readonly type: ModelFieldType; readonly nullable: boolean };
	readonly message: string;
}

/** The account a row belongs to, which only the signed-in request names. */
const isOwnerColumn = ({ name, references }: ColumnDescription) =>
	name === 'user_id' && references === 'users';

/** The column as the generators describe one. */
function columnSpec(column: ColumnDescription): FieldSpec {
	const values = column.labels?.length ? column.labels : undefined;

	const type = values ? 'enum' : (COLUMN_TYPES.get(column.base) ?? 'text');

	const [first, second] = [...(/\((\d+)(?:,(\d+))?\)/.exec(column.type)?.slice(1) ?? [])].map(
		(digits) => (digits === undefined ? undefined : Number(digits)),
	);

	return {
		name: column.name,
		type,
		nullable: column.nullable,
		unique: column.unique === true,
		index: false,
		...(values ? { values } : {}),
		...(column.base === 'smallint' ? { smallint: true } : {}),
		...(isOwnerColumn(column) ? { owner: true } : {}),
		...(type === 'string' && first ? { length: first } : {}),
		...(type === 'decimal' && first ? { precision: first, scale: second ?? 0 } : {}),
	};
}

/** The query builder quotes these names only. */
const PLAIN_IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** The `field.*` that declares a column, or undefined when the model layer cannot represent it. */
function columnFieldType(column: ColumnDescription): ModelFieldType | undefined {
	if (!PLAIN_IDENTIFIER.test(column.name) || column.name === '__proto__') {
		return undefined;
	}

	if (column.enumerated) {
		return 'string';
	}

	const type = COLUMN_TYPES.get(column.base);

	return type && FIELD_TYPES[type].field;
}

function modelName(model: RegisteredModel): string {
	return String(Object.getOwnPropertyDescriptor(model, 'name')?.value);
}

function modelShape(model: RegisteredModel): ModelShape {
	const name = modelName(model);

	const { name: table, primaryKey } = modelTable(model);

	const casts: Record<string, unknown> = { ...(Reflect.get(model, '$casts') ?? {}) };

	const databaseColumns: readonly string[] = Reflect.get(model, '$databaseColumns') ?? [];

	return {
		name,
		table,
		primaryKey,
		databaseColumns,
		fields: Object.entries(modelColumns(model)).map(([column, declared]) => ({
			name: column,
			...declared,
			...(typeof casts[column] === 'string' ? { cast: casts[column] } : {}),
		})),
	};
}

function selectModels(models: readonly RegisteredModel[], name?: string): ModelShape[] {
	const shapes = models.map(modelShape).sort((a, b) => a.name.localeCompare(b.name));

	if (name === undefined) {
		return shapes;
	}

	const selected = shapes.filter((shape) => shape.name === name);

	if (!selected.length) {
		throw new Error(
			`No registered model is named ${name}. Registered: ${shapes.map((shape) => shape.name).join(', ') || 'none'}.`,
		);
	}

	return selected;
}

const nullability = (nullable: boolean) => (nullable ? 'nullable' : 'NOT NULL');

/** Where one model and its readable table disagree. */
function compareColumns(
	shape: ModelShape,
	columns: readonly ColumnDescription[],
	{ view = false, rls = false }: { readonly view?: boolean; readonly rls?: boolean } = {},
): Drift[] {
	const { name: model, table } = shape;

	const found: Drift[] = [];

	const byName = new Map(columns.map((column) => [column.name, column]));

	for (const field of shape.fields) {
		const column = byName.get(field.name);

		const at = { model, table, field: field.name };

		if (!column) {
			found.push({
				...at,
				problem: 'missing-column',
				message: `field ${field.name} has no column in ${table}`,
			});
			continue;
		}

		const type = columnFieldType(column);

		// A view column's nullability is unknown, so the declared one stands.
		const nullable = view ? (field.nullable ?? true) : column.nullable;

		const expected = type && { type, nullable };

		if (field.type && type && !field.cast && field.type !== type) {
			found.push({
				...at,
				problem: 'type',
				expected,
				message: `field ${field.name} is field.${field.type}() but the column is ${escapeUnprintable(column.type)} (${fieldSource(type, nullable)})`,
			});
		}

		if (field.nullable !== undefined && field.nullable !== nullable) {
			found.push({
				...at,
				problem: 'nullability',
				expected,
				message: `field ${field.name} is ${nullability(field.nullable)} but the column is ${nullability(column.nullable)}`,
			});
		}
	}

	// The tenant column of a table with row-level security is filled by its default, so a model
	// need not declare it.
	const declared = new Set([
		...shape.fields.map((field) => field.name),
		...(shape.databaseColumns ?? []),
		...(rls ? ['tenant_id'] : []),
	]);

	for (const column of columns) {
		const type = columnFieldType(column);

		// A column the model layer cannot represent has no field to add.
		if (type && !declared.has(column.name)) {
			found.push({
				model,
				table,
				field: column.name,
				problem: 'missing-field',
				expected: { type, nullable: column.nullable },
				message: `column ${column.name} is not in the model`,
			});
		}
	}

	return found;
}

/** Compare models with their tables, reading only the catalog as the runtime role. */
function findDrift(app: CommandBootstrappedApp, name?: string) {
	return compareModels(app.models, (tables) => describeTables(app, tables), name);
}

/** The same comparison over whatever reads the catalog. */
async function compareModels(
	registered: readonly RegisteredModel[],
	describe: (tables: readonly string[]) => Promise<readonly TableDescription[]>,
	name?: string,
) {
	const models = selectModels(registered, name);

	if (!models.length) {
		return { models, drift: [] };
	}

	const tables = new Map(
		(await describe([...new Set(models.map((model) => model.table))])).map((table) => [
			table.name,
			table,
		]),
	);

	const drift = models.flatMap((shape): Drift[] => {
		const table = tables.get(shape.table);

		const at = { model: shape.name, table: shape.table };

		if (!table) {
			return [{ ...at, problem: 'missing-table', message: `table ${shape.table} does not exist` }];
		}

		if (!table.readable) {
			return [
				{
					...at,
					problem: 'unreadable-table',
					message: `the runtime role cannot read table ${shape.table}`,
				},
			];
		}

		return compareColumns(shape, table.columns ?? [], table);
	});

	return { models, drift };
}

/** Problems a rewrite of the `fields` block resolves. */
const syncable = ({ problem }: Drift) =>
	problem !== 'missing-table' && problem !== 'unreadable-table';

/** One line per drifted model. */
function driftLines(drift: readonly Drift[]): string[] {
	return [...Map.groupBy(drift, (item) => item.model)].map(([model, items]) => {
		const fix = items.some(syncable) ? `; run bun strata model:sync ${model}` : '';

		return `${model}: ${items.map((item) => item.message).join(', ')}${fix}`;
	});
}

export type { Drift, ModelShape, RegisteredModel };
export {
	columnFieldType,
	columnSpec,
	isOwnerColumn,
	compareColumns,
	compareModels,
	PLAIN_IDENTIFIER,
	driftLines,
	findDrift,
	modelName,
	modelShape,
	selectModels,
	syncable,
};
