import { fullTextVector, textSearchQuery } from './fullText.ts';
import { buildInClause } from './queryMembership.ts';
import { pushParam, qualifyColumn, resolveQualifiedColumn } from './querySql.ts';
import type { SqlDialect } from './sqlDialects.ts';
import type { TableDefinition } from './table.ts';
import type { QueryFilterValue, QueryOperator, QueryOptions, QueryWhere } from './types.ts';
import type { WhereNode } from './whereBuilder.ts';

function isQueryOperator(value: QueryFilterValue): value is QueryOperator {
	return (
		value !== null && !Array.isArray(value) && !(value instanceof Date) && typeof value === 'object'
	);
}

const SUPPORTED_OPERATORS: ReadonlySet<string> = new Set([
	'eq',
	'ne',
	'in',
	'notIn',
	'gt',
	'gte',
	'lt',
	'lte',
	'isNull',
	'ilike',
	'tsMatch',
]);

function assertDefinedValues(values: readonly unknown[]): void {
	for (const value of values) {
		if (value === undefined) {
			throw new TypeError(
				'WHERE values must not be undefined; omit the filter or use null explicitly.',
			);
		}
	}
}

const SCALAR_OPERANDS = 'a string, number, bigint, boolean, Date or null';

function isComparableOperand(value: unknown): boolean {
	return (
		typeof value === 'string' ||
		typeof value === 'number' ||
		typeof value === 'bigint' ||
		value instanceof Date
	);
}

function isScalarOperand(value: unknown): boolean {
	return value === null || typeof value === 'boolean' || isComparableOperand(value);
}

/** Bound parameters must be scalars; objects, arrays, functions and symbols never reach SQL. */
function assertScalarOperands(
	column: string,
	label: string,
	values: readonly unknown[],
	accepts: (value: unknown) => boolean = isScalarOperand,
	expected = SCALAR_OPERANDS,
): void {
	for (const value of values) {
		if (!accepts(value)) {
			throw new TypeError(`WHERE ${label} for ${column} must be ${expected}.`);
		}
	}
}

function assertDefinedFilter(
	column: string,
	value: QueryFilterValue | undefined,
): asserts value is QueryFilterValue {
	if (value === undefined) {
		throw new TypeError(
			`WHERE value for ${column} must not be undefined; omit the filter or use null explicitly.`,
		);
	}

	if (Array.isArray(value)) {
		assertDefinedValues(value);
		assertScalarOperands(column, 'values', value);
	} else if (isQueryOperator(value)) {
		const operands = Object.values(value);

		if (!operands.length || (Object.hasOwn(value, 'isNull') && typeof value.isNull !== 'boolean')) {
			throw new TypeError(
				`WHERE operator for ${column} must produce a condition. Use isNull with a boolean.`,
			);
		}

		for (const key of ['in', 'notIn'] as const) {
			if (Object.hasOwn(value, key) && value[key] !== undefined && !Array.isArray(value[key])) {
				throw new TypeError(`WHERE ${key} operand for ${column} must be an array.`);
			}
		}

		for (const operand of operands) {
			assertDefinedValues(Array.isArray(operand) ? operand : [operand]);
		}

		for (const key of ['eq', 'ne'] as const) {
			if (Object.hasOwn(value, key)) {
				assertScalarOperands(column, `${key} operand`, [value[key]]);
			}
		}

		for (const key of ['in', 'notIn'] as const) {
			if (Object.hasOwn(value, key)) {
				assertScalarOperands(column, `${key} values`, value[key] ?? []);
			}
		}

		for (const key of ['gt', 'gte', 'lt', 'lte'] as const) {
			if (Object.hasOwn(value, key)) {
				assertScalarOperands(
					column,
					`${key} operand`,
					[value[key]],
					isComparableOperand,
					'a string, number, bigint or Date',
				);
			}
		}

		if (Object.hasOwn(value, 'ilike')) {
			assertScalarOperands(
				column,
				'ilike operand',
				[value.ilike],
				(operand) => typeof operand === 'string',
				'a string',
			);
		}
	} else {
		assertScalarOperands(column, 'value', [value]);
	}
}

function assertDefinedWhere<TEntity extends object>(where: QueryWhere<TEntity>): void {
	for (const [column, value] of Object.entries(where)) {
		assertDefinedFilter(column, value);
	}
}

function buildOperatorClauses(
	dialect: SqlDialect,
	column: string,
	operator: QueryOperator,
	params: unknown[],
): string[] {
	const clauses: string[] = [];

	const unsupported = Object.keys(operator).filter((key) => !SUPPORTED_OPERATORS.has(key));

	if (unsupported.length > 0) {
		throw new Error(
			`Unsupported query operator(s) for ${column}: ${unsupported.join(', ')}. Supported: ${[...SUPPORTED_OPERATORS].join(', ')}.`,
		);
	}

	if (operator.isNull === true) {
		clauses.push(`${column} IS NULL`);
	}

	if (operator.isNull === false) {
		clauses.push(`${column} IS NOT NULL`);
	}

	if (operator.eq !== undefined) {
		if (operator.eq === null) {
			clauses.push(`${column} IS NULL`);
		} else {
			clauses.push(`${column} = ${pushParam(dialect, params, operator.eq)}`);
		}
	}

	if (operator.ne !== undefined) {
		if (operator.ne === null) {
			clauses.push(`${column} IS NOT NULL`);
		} else {
			clauses.push(`${column} <> ${pushParam(dialect, params, operator.ne)}`);
		}
	}

	if (operator.in !== undefined) {
		clauses.push(buildInClause(dialect, column, operator.in, params));
	}

	if (operator.notIn !== undefined) {
		clauses.push(buildInClause(dialect, column, operator.notIn, params, true));
	}

	if (operator.gt !== undefined) {
		clauses.push(`${column} > ${pushParam(dialect, params, operator.gt)}`);
	}

	if (operator.gte !== undefined) {
		clauses.push(`${column} >= ${pushParam(dialect, params, operator.gte)}`);
	}

	if (operator.lt !== undefined) {
		clauses.push(`${column} < ${pushParam(dialect, params, operator.lt)}`);
	}

	if (operator.lte !== undefined) {
		clauses.push(`${column} <= ${pushParam(dialect, params, operator.lte)}`);
	}

	if (operator.ilike !== undefined) {
		clauses.push(
			`${column} ${dialect.ilikeOperator()} ${pushParam(dialect, params, operator.ilike)}`,
		);
	}

	if (operator.tsMatch !== undefined) {
		const { query, config } = textSearchQuery(operator.tsMatch);

		clauses.push(`${column} @@ plainto_tsquery('${config}', ${pushParam(dialect, params, query)})`);
	}

	if (!clauses.length) {
		throw new TypeError(`WHERE operator for ${column} must produce a condition.`);
	}

	return clauses;
}

function appendWhereParts<TEntity extends object>(
	dialect: SqlDialect,
	tableName: string,
	where: QueryWhere<TEntity>,
	params: unknown[],
): string {
	const clauses: string[] = [];

	// Qualified and declared column filters alike are read through QueryWhere's string-keyed half.
	const filters: Partial<Record<string, QueryFilterValue>> = where;

	for (const [columnName, filterValue] of Object.entries(filters)) {
		assertDefinedFilter(columnName, filterValue);

		const column = resolveQualifiedColumn(dialect, tableName, columnName);

		if (Array.isArray(filterValue)) {
			clauses.push(buildInClause(dialect, column, filterValue, params));
			continue;
		}

		if (isQueryOperator(filterValue)) {
			clauses.push(...buildOperatorClauses(dialect, column, filterValue, params));
			continue;
		}

		if (filterValue === null) {
			clauses.push(`${column} IS NULL`);
			continue;
		}

		clauses.push(`${column} = ${pushParam(dialect, params, filterValue)}`);
	}

	return clauses.join(' AND ');
}

function buildWhereClause<TEntity extends object>(
	dialect: SqlDialect,
	tableName: string,
	where: QueryWhere<TEntity> = {},
): { clause: string; params: unknown[] } {
	const params: unknown[] = [];

	const body = appendWhereParts(dialect, tableName, where, params);

	return {
		clause: body.length > 0 ? ` WHERE ${body}` : '',
		params,
	};
}

function remapExistsSql(sql: string, existsParams: readonly unknown[], params: unknown[]): string {
	const offset = params.length;

	params.push(...existsParams);

	return sql.replace(/\$(\d+)/g, (_match, index: string) => `$${offset + Number(index)}`);
}

function buildWhereNodeClause<TEntity extends object>(
	dialect: SqlDialect,
	tableName: string,
	node: WhereNode<TEntity>,
	params: unknown[],
): string {
	if ('fullText' in node) {
		const { query, config } = textSearchQuery({
			query: node.fullText.query,
			config: node.fullText.config,
		});

		const vector = fullTextVector(node.fullText.columns, config, (column) =>
			qualifyColumn(dialect, tableName, column),
		);

		return `${vector} @@ plainto_tsquery('${config}', ${pushParam(dialect, params, query)})`;
	}

	if ('compareRow' in node) {
		const { columns, operator, values } = node.compareRow;

		if (
			!Array.isArray(columns) ||
			!columns.length ||
			!Array.isArray(values) ||
			columns.length !== values.length ||
			!['lt', 'gt'].includes(operator) ||
			Array.from(columns).some((column) => typeof column !== 'string' || !column.length)
		) {
			throw new TypeError('Invalid row comparison columns, values or operator.');
		}

		assertDefinedValues(values);

		return `(${columns.map((column) => qualifyColumn(dialect, tableName, column)).join(', ')}) ${operator === 'lt' ? '<' : '>'} (${values.map((value) => pushParam(dialect, params, value)).join(', ')})`;
	}

	if ('exists' in node) {
		const body = remapExistsSql(node.exists.sql, node.exists.params, params);

		return `${node.exists.not ? 'NOT ' : ''}EXISTS (${body})`;
	}

	if ('where' in node) {
		return appendWhereParts(dialect, tableName, node.where, params);
	}

	const grouped = buildWhereGroupClause(dialect, tableName, node.group, params);

	if (!grouped) {
		return '';
	}

	return grouped.includes(' OR ') ? `(${grouped})` : grouped;
}

function buildWhereGroupClause<TEntity extends object>(
	dialect: SqlDialect,
	tableName: string,
	nodes: readonly WhereNode<TEntity>[],
	params: unknown[],
): string {
	let result = '';

	for (const node of nodes) {
		const part = buildWhereNodeClause(dialect, tableName, node, params);

		if (!part) {
			continue;
		}

		if (!result) {
			result = part;
			continue;
		}

		result = node.kind === 'or' ? `${result} OR ${part}` : `${result} AND ${part}`;
	}

	if (!result) {
		return '';
	}

	return result;
}

function buildAdvancedWhereClause<TEntity extends object>(
	dialect: SqlDialect,
	tableName: string,
	where: QueryWhere<TEntity> = {},
	whereNodes: readonly WhereNode<TEntity>[] = [],
	params: unknown[] = [],
): { clause: string; params: unknown[] } {
	const nodes: WhereNode<TEntity>[] = [];

	if (Object.keys(where).length > 0) {
		nodes.push({ kind: 'and', where });
	}

	nodes.push(...whereNodes);

	const combined = buildWhereGroupClause(dialect, tableName, nodes, params);

	return {
		clause: combined ? ` WHERE ${combined}` : '',
		params,
	};
}

function resolveSoftDeleteColumn<TEntity>(table: TableDefinition<TEntity>): string | null {
	if (!table.softDeletes) {
		return null;
	}

	if (table.softDeletes === true) {
		return 'deleted_at';
	}

	return table.softDeletes.column ?? 'deleted_at';
}

function appendSoftDeleteScope<TEntity extends object>(
	dialect: SqlDialect,
	table: TableDefinition<TEntity>,
	options: Pick<QueryOptions<TEntity>, 'withTrashed' | 'onlyTrashed'>,
	clauses: string[],
): void {
	const column = resolveSoftDeleteColumn(table);

	if (!column) {
		return;
	}

	const qualifiedColumn = qualifyColumn(dialect, table.name, column);

	if (options.onlyTrashed) {
		clauses.push(`${qualifiedColumn} IS NOT NULL`);

		return;
	}

	if (!options.withTrashed) {
		clauses.push(`${qualifiedColumn} IS NULL`);
	}
}

function buildQueryWhereClause<TEntity extends object>(
	dialect: SqlDialect,
	table: TableDefinition<TEntity>,
	options: Pick<QueryOptions<TEntity>, 'where' | 'withTrashed' | 'onlyTrashed'> = {},
	whereNodes: readonly WhereNode<TEntity>[] = [],
	params: unknown[] = [],
): { clause: string; params: unknown[] } {
	const { clause, params: whereParams } = buildAdvancedWhereClause(
		dialect,
		table.name,
		options.where ?? {},
		whereNodes,
		params,
	);

	const softDeleteClauses: string[] = [];

	appendSoftDeleteScope(dialect, table, options, softDeleteClauses);

	if (softDeleteClauses.length === 0) {
		return { clause, params: whereParams };
	}

	const base = clause.replace(/^ WHERE /, '');

	const scope = softDeleteClauses.join(' AND ');

	return {
		clause: base ? ` WHERE (${base}) AND ${scope}` : ` WHERE ${scope}`,
		params: whereParams,
	};
}

export {
	assertDefinedWhere,
	appendSoftDeleteScope,
	appendWhereParts,
	buildAdvancedWhereClause,
	buildQueryWhereClause,
	buildWhereClause,
	remapExistsSql,
	resolveSoftDeleteColumn,
};
