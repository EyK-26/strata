import { QueryInputError } from '@getstrata/core/database/errors';

import {
	assertDeclaredColumns,
	buildReturningColumns,
	getDefinedColumnEntries,
} from './queryClauses.ts';
import { assertIdentifierValue, queryOperands } from './queryExpression.ts';
import { POSTGRES_MAX_PARAMETERS } from './queryMembership.ts';
import { pushParam, qualifyColumn, quoteIdentifier, returningSuffix } from './querySql.ts';
import {
	appendSoftDeleteScope,
	buildAdvancedWhereClause,
	buildQueryWhereClause,
	resolveSoftDeleteColumn,
} from './queryWhere.ts';
import type { SqlDialect } from './sqlDialects.ts';
import type { TableDefinition } from './table.ts';
import type { MutationValues, QueryOptions, QueryWhere, UpdateValues } from './types.ts';
import type { WhereNode } from './whereBuilder.ts';

function buildInsertQuery<TEntity extends object, PrimaryKey extends keyof TEntity & string>(
	dialect: SqlDialect,
	table: TableDefinition<TEntity, PrimaryKey>,
	values: MutationValues<TEntity>,
): { text: string; params: unknown[] } {
	const entries = getDefinedColumnEntries(table, values);

	if (entries.length === 0) {
		throw new Error(`Cannot insert into ${table.name} without any column values.`);
	}

	const params: unknown[] = [];

	const columns = entries.map(([column]) => quoteIdentifier(dialect, column)).join(', ');

	const placeholders = entries.map(([, value]) => pushParam(dialect, params, value)).join(', ');

	const returningColumns = buildReturningColumns(dialect, table);

	return {
		text: `INSERT INTO ${quoteIdentifier(dialect, table.name)} (${columns}) VALUES (${placeholders})${returningSuffix(dialect, returningColumns)}`,
		params,
	};
}

function assertParameterLimit(count: number): void {
	if (count > POSTGRES_MAX_PARAMETERS) {
		throw new RangeError('PostgreSQL queries cannot exceed 65535 bound parameters.');
	}
}

function insertedRowCount(result: { count: number } | undefined): number {
	if (!result || !Number.isSafeInteger(result.count) || result.count < 0) {
		throw new Error('PostgreSQL did not return a valid inserted row count.');
	}

	return result.count;
}

/** Preserve per-row column defaults in a bounded sequence of multi-row PostgreSQL INSERTs. */
function* buildInsertManyQueries<TEntity extends object, PrimaryKey extends keyof TEntity & string>(
	dialect: SqlDialect,
	table: TableDefinition<TEntity, PrimaryKey>,
	records: readonly MutationValues<TEntity>[],
): Generator<{ text: string; params: unknown[] }> {
	type Column = keyof TEntity & string;

	let batch: Array<Map<Column, unknown>> = [];

	let columns = new Set<Column>();

	const statement = () => {
		const params: unknown[] = [];

		const names = [...columns];

		const target = quoteIdentifier(dialect, table.name);

		const columnList = names.map((column) => quoteIdentifier(dialect, column)).join(', ');

		const values = batch.map((row) => {
			const cells = names.map((column) =>
				row.has(column) ? pushParam(dialect, params, row.get(column)) : 'DEFAULT',
			);

			return `(${cells.join(', ')})`;
		});

		const insert = `INSERT INTO ${target} (${columnList}) VALUES ${values.join(', ')} RETURNING 1`;

		return {
			text: `WITH inserted AS (${insert}) SELECT count(*)::integer AS count FROM inserted`,
			params,
		};
	};

	for (const record of records) {
		const entries = getDefinedColumnEntries(table, record);

		if (!entries.length) {
			throw new Error(`Cannot insert into ${table.name} without any column values.`);
		}

		assertParameterLimit(entries.length);

		const addedColumns = entries.filter(([column]) => !columns.has(column)).length;

		// Cap the full VALUES grid, including DEFAULT cells for sparse inputs.
		if ((batch.length + 1) * (columns.size + addedColumns) > POSTGRES_MAX_PARAMETERS) {
			yield statement();
			batch = [];
			columns = new Set<Column>();
		}

		for (const [column] of entries) {
			columns.add(column);
		}

		batch.push(new Map(entries));
	}

	if (batch.length) {
		yield statement();
	}
}

function buildUpsertQuery<TEntity extends object, PrimaryKey extends keyof TEntity & string>(
	dialect: SqlDialect,
	table: TableDefinition<TEntity, PrimaryKey>,
	values: MutationValues<TEntity>,
	conflictColumns: readonly string[],
	updateColumns?: readonly string[],
): { text: string; params: unknown[] } {
	const declared = new Set<string>(table.columns);

	for (const column of conflictColumns) {
		if (!declared.has(column)) {
			throw new TypeError(
				`Upsert conflictColumns includes undeclared column ${column} on ${table.name}.`,
			);
		}
	}

	for (const column of updateColumns ?? []) {
		if (!declared.has(column)) {
			throw new TypeError(
				`Upsert updateColumns includes undeclared column ${column} on ${table.name}.`,
			);
		}
	}

	const entries = getDefinedColumnEntries(table, values);

	if (entries.length === 0) {
		throw new Error(`Cannot upsert into ${table.name} without any column values.`);
	}

	if (conflictColumns.length === 0) {
		throw new Error(`Cannot upsert into ${table.name} without any conflict columns.`);
	}

	const insertable = new Set<string>(entries.map(([column]) => column));

	const conflict = new Set(conflictColumns);

	const updatable =
		updateColumns ?? entries.map(([column]) => column).filter((c) => !conflict.has(c));

	for (const column of updatable) {
		if (!insertable.has(column)) {
			throw new TypeError(
				`Upsert updateColumns includes ${column} without a defined insert value.`,
			);
		}
	}

	const params: unknown[] = [];

	const columns = entries.map(([column]) => quoteIdentifier(dialect, column)).join(', ');

	const placeholders = entries.map(([, value]) => pushParam(dialect, params, value)).join(', ');

	const returningColumns = buildReturningColumns(dialect, table);

	const suffix = dialect.upsertSuffix(conflictColumns, updatable);

	return {
		text: `INSERT INTO ${quoteIdentifier(dialect, table.name)} (${columns}) VALUES (${placeholders})${suffix}${returningSuffix(dialect, returningColumns)}`,
		params,
	};
}

function buildIncrementQuery<TEntity extends object, PrimaryKey extends keyof TEntity & string>(
	dialect: SqlDialect,
	table: TableDefinition<TEntity, PrimaryKey>,
	id: TEntity[PrimaryKey],
	column: keyof TEntity & string,
	amount: number,
	extra: UpdateValues<TEntity, PrimaryKey> = {},
	scope: QueryOptions<TEntity> = {},
): { text: string; params: unknown[] } {
	if (!Number.isFinite(amount)) {
		throw new Error('Increment amount must be a finite number.');
	}

	if (!table.columns.includes(column)) {
		throw new Error(`Unknown column ${String(column)} on ${table.name}.`);
	}

	const params: unknown[] = [];

	const target = quoteIdentifier(dialect, column);

	const assignments = [`${target} = ${target} + ${pushParam(dialect, params, amount)}`];

	for (const [name, value] of getDefinedColumnEntries(table, extra, {
		exclude: [table.primaryKey, column],
	})) {
		assignments.push(`${quoteIdentifier(dialect, name)} = ${pushParam(dialect, params, value)}`);
	}

	const primaryKeyPlaceholder = pushParam(dialect, params, id);

	const returningColumns = buildReturningColumns(dialect, table);

	const scopeSuffix = scopedKeySuffix(dialect, table, scope, params);

	return {
		text: `UPDATE ${quoteIdentifier(dialect, table.name)} SET ${assignments.join(', ')} WHERE ${quoteIdentifier(dialect, table.primaryKey)} = ${primaryKeyPlaceholder}${scopeSuffix}${returningSuffix(dialect, returningColumns)}`,
		params,
	};
}

function scopedKeySuffix<TEntity extends object, PrimaryKey extends keyof TEntity & string>(
	dialect: SqlDialect,
	table: TableDefinition<TEntity, PrimaryKey>,
	scope: QueryOptions<TEntity>,
	params: unknown[],
): string {
	assertWriteOptions(scope);

	const { clause } = buildQueryWhereClause(dialect, table, scope, scope.whereNodes ?? [], params);

	return clause ? ` AND (${clause.slice(' WHERE '.length)})` : '';
}

function buildUpdateQuery<TEntity extends object, PrimaryKey extends keyof TEntity & string>(
	dialect: SqlDialect,
	table: TableDefinition<TEntity, PrimaryKey>,
	id: TEntity[PrimaryKey],
	changes: UpdateValues<TEntity, PrimaryKey>,
	scope?: QueryOptions<TEntity>,
): { text: string; params: unknown[] } {
	const entries = getDefinedColumnEntries(table, changes, {
		exclude: [table.primaryKey],
	});

	if (entries.length === 0) {
		throw new Error(`Cannot update ${table.name} without any changed column values.`);
	}

	const params: unknown[] = [];

	const setClause = entries
		.map(
			([column, value]) =>
				`${quoteIdentifier(dialect, column)} = ${pushParam(dialect, params, value)}`,
		)
		.join(', ');

	const primaryKeyPlaceholder = pushParam(dialect, params, id);

	const returningColumns = buildReturningColumns(dialect, table);

	const scopeClauses: string[] = [];

	appendSoftDeleteScope(dialect, table, {}, scopeClauses);

	const scopeSuffix = scope
		? scopedKeySuffix(dialect, table, scope, params)
		: scopeClauses.length > 0
			? ` AND ${scopeClauses.join(' AND ')}`
			: '';

	return {
		text: `UPDATE ${quoteIdentifier(dialect, table.name)} SET ${setClause} WHERE ${quoteIdentifier(dialect, table.primaryKey)} = ${primaryKeyPlaceholder}${scopeSuffix}${returningSuffix(dialect, returningColumns)}`,
		params,
	};
}

function buildSoftDeleteByIdQuery<
	TEntity extends object,
	PrimaryKey extends keyof TEntity & string,
>(
	dialect: SqlDialect,
	table: TableDefinition<TEntity, PrimaryKey>,
	id: TEntity[PrimaryKey],
	deletedAt: Date,
): { text: string; params: unknown[] } {
	const deletedAtColumn = resolveSoftDeleteColumn(table);

	if (!deletedAtColumn) {
		throw new Error(`Table ${table.name} does not support soft deletes.`);
	}

	const returningColumns = buildReturningColumns(dialect, table);

	const scopeClauses: string[] = [];

	appendSoftDeleteScope(dialect, table, {}, scopeClauses);
	const scopeSuffix = scopeClauses.length > 0 ? ` AND ${scopeClauses.join(' AND ')}` : '';

	const params: unknown[] = [];

	const deletedAtPlaceholder = pushParam(dialect, params, deletedAt);

	assertIdentifierValue(id);

	const idPlaceholder = pushParam(dialect, params, id);

	return {
		text: `UPDATE ${quoteIdentifier(dialect, table.name)} SET ${quoteIdentifier(dialect, deletedAtColumn)} = ${deletedAtPlaceholder} WHERE ${quoteIdentifier(dialect, table.primaryKey)} = ${idPlaceholder}${scopeSuffix}${returningSuffix(dialect, returningColumns)}`,
		params,
	};
}

function buildRestoreByIdQuery<TEntity extends object, PrimaryKey extends keyof TEntity & string>(
	dialect: SqlDialect,
	table: TableDefinition<TEntity, PrimaryKey>,
	id: TEntity[PrimaryKey],
): { text: string; params: unknown[] } {
	const deletedAtColumn = resolveSoftDeleteColumn(table);

	if (!deletedAtColumn) {
		throw new Error(`Table ${table.name} does not support soft deletes.`);
	}

	const returningColumns = buildReturningColumns(dialect, table);

	const params: unknown[] = [];

	const deletedAtPlaceholder = pushParam(dialect, params, null);

	assertIdentifierValue(id);

	const idPlaceholder = pushParam(dialect, params, id);

	return {
		text: `UPDATE ${quoteIdentifier(dialect, table.name)} SET ${quoteIdentifier(dialect, deletedAtColumn)} = ${deletedAtPlaceholder} WHERE ${quoteIdentifier(dialect, table.primaryKey)} = ${idPlaceholder} AND ${qualifyColumn(dialect, table.name, deletedAtColumn)} IS NOT NULL${returningSuffix(dialect, returningColumns)}`,
		params,
	};
}

function buildDeleteByIdQuery<TEntity extends object, PrimaryKey extends keyof TEntity & string>(
	dialect: SqlDialect,
	table: TableDefinition<TEntity, PrimaryKey>,
	id: TEntity[PrimaryKey],
): { text: string; params: unknown[] } {
	const params: unknown[] = [];

	assertIdentifierValue(id);

	const idPlaceholder = pushParam(dialect, params, id);

	const returning = returningSuffix(
		dialect,
		`${quoteIdentifier(dialect, table.primaryKey)} AS ${quoteIdentifier(dialect, 'deleted_id')}`,
	);

	return {
		text: `DELETE FROM ${quoteIdentifier(dialect, table.name)} WHERE ${quoteIdentifier(dialect, table.primaryKey)} = ${idPlaceholder}${returning}`,
		params,
	};
}

function assertRestrictedWrite<TEntity extends object>(
	dialect: SqlDialect,
	tableName: string,
	where: QueryWhere<TEntity>,
	nodes: readonly WhereNode<TEntity>[],
): void {
	const check = (filter: QueryWhere<TEntity>) => {
		for (const value of Object.values(filter)) {
			if (queryOperands(value)?.notIn?.length === 0) {
				throw new QueryInputError('Conditional writes do not support an empty NOT IN filter.');
			}
		}
	};

	const visit = (group: readonly WhereNode<TEntity>[]) => {
		for (const node of group) {
			if ('where' in node) {
				check(node.where);
			} else if ('group' in node) {
				visit(node.group);
			}
		}
	};

	check(where);
	visit(nodes);

	if (!buildAdvancedWhereClause(dialect, tableName, where, nodes).clause) {
		throw new QueryInputError('Conditional writes require an explicit predicate.');
	}
}

function assertWriteOptions<TEntity extends object>(options: QueryOptions<TEntity>): void {
	for (const key of [
		'joins',
		'groupBy',
		'having',
		'select',
		'orderBy',
		'limit',
		'offset',
		'lock',
	] as const) {
		if (options[key] !== undefined) {
			throw new Error(`Conditional writes do not support ${key}.`);
		}
	}
}

/** Single-statement writes: predicates and protected scopes stay in the mutation. */
function buildConditionalWriteQuery<
	TEntity extends object,
	PrimaryKey extends keyof TEntity & string,
>(
	dialect: SqlDialect,
	table: TableDefinition<TEntity, PrimaryKey>,
	operation: 'update' | 'delete',
	changes: UpdateValues<TEntity, PrimaryKey>,
	options: QueryOptions<TEntity>,
	returning?: readonly (keyof TEntity & string)[],
): { text: string; params: unknown[] } {
	assertWriteOptions(options);

	const params: unknown[] = [];

	assertRestrictedWrite(dialect, table.name, options.where ?? {}, options.whereNodes ?? []);

	const columns = returning ?? [table.primaryKey];

	if (!columns.length || columns.some((column) => !table.columns.includes(column))) {
		throw new Error('RETURNING columns must be nonempty declared table columns.');
	}

	const deletedAt = resolveSoftDeleteColumn(table);

	const values = operation === 'delete' && deletedAt ? { [deletedAt]: new Date() } : changes;

	let prefix: string;

	if (operation === 'update' || deletedAt) {
		assertDeclaredColumns(table, values, 'Write values');
		const entries = Object.entries(values).filter(([, value]) => value !== undefined);

		if (!entries.length) {
			throw new Error('Conditional updates require at least one value.');
		}

		if (entries.some(([column]) => column === table.primaryKey)) {
			throw new Error('Conditional updates require declared non-primary-key columns.');
		}

		const assignments = entries.map(
			([column, value]) =>
				`${quoteIdentifier(dialect, column)} = ${pushParam(dialect, params, value)}`,
		);

		prefix = `UPDATE ${quoteIdentifier(dialect, table.name)} SET ${assignments.join(', ')}`;
	} else {
		prefix = `DELETE FROM ${quoteIdentifier(dialect, table.name)}`;
	}

	const { clause } = buildQueryWhereClause(
		dialect,
		table,
		options,
		options.whereNodes ?? [],
		params,
	);

	assertParameterLimit(params.length);

	return {
		text:
			prefix +
			clause +
			returningSuffix(
				dialect,
				columns.map((column) => quoteIdentifier(dialect, column)).join(', '),
			),
		params,
	};
}

export {
	assertRestrictedWrite,
	buildConditionalWriteQuery,
	buildInsertManyQueries,
	insertedRowCount,
	buildDeleteByIdQuery,
	buildIncrementQuery,
	buildInsertQuery,
	buildRestoreByIdQuery,
	buildSoftDeleteByIdQuery,
	buildUpdateQuery,
	buildUpsertQuery,
};
