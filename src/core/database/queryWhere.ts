import { QueryInputError } from './errors';
import { fullTextVector, textSearchQuery } from './fullText.ts';
import { isDatabaseScalar, queryOperands } from './queryExpression.ts';
import { buildInClause, postgresArrayText } from './queryMembership.ts';
import {
	assertExactParameter,
	pushParam,
	qualifyColumn,
	resolveQualifiedColumn,
} from './querySql.ts';
import type { SqlDialect } from './sqlDialects.ts';
import type { TableDefinition } from './table.ts';
import type { QueryOperator, QueryOptions, QueryWhere } from './types.ts';
import type { WhereNode } from './whereBuilder.ts';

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
	'json',
	'array',
]);

function assertDefinedValues(values: readonly unknown[]): void {
	for (const value of values) {
		if (value === undefined) {
			throw new QueryInputError(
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

/** Bound parameters must be scalars; objects, arrays, functions and symbols never reach SQL. */
function assertScalarOperands(
	column: string,
	label: string,
	values: readonly unknown[],
	accepts: (value: unknown) => boolean = isDatabaseScalar,
	expected = SCALAR_OPERANDS,
): void {
	for (const value of values) {
		if (!accepts(value)) {
			throw new QueryInputError(`WHERE ${label} for ${column} must be ${expected}.`);
		}

		assertExactParameter(value, `WHERE ${label} for ${column}`);
	}
}

/**
 * Null members follow the scalar null rule: `in` also matches IS NULL and `notIn` also
 * excludes it, instead of SQL's three-valued `IN (..., NULL)` that never matches a null row.
 */
function buildMembershipFilter(
	dialect: SqlDialect,
	column: string,
	values: readonly unknown[],
	params: unknown[],
	negated = false,
): string {
	const members = values.filter((value) => value !== null);

	if (members.length === values.length) {
		return buildInClause(dialect, column, values, params, negated);
	}

	const nullTest = `${column} ${negated ? 'IS NOT NULL' : 'IS NULL'}`;

	if (!members.length) {
		return nullTest;
	}

	const membership = buildInClause(dialect, column, members, params, negated);

	return `(${membership} ${negated ? 'AND' : 'OR'} ${nullTest})`;
}

function assertJsonValue(value: unknown, ancestors = new Set<object>()): void {
	if (value === null || typeof value === 'boolean') {
		return;
	}

	if (typeof value === 'string' || typeof value === 'number') {
		assertExactParameter(value, 'JSONB value');

		return;
	}

	if (
		typeof value !== 'object' ||
		ancestors.has(value) ||
		ancestors.size >= 100 ||
		(!Array.isArray(value) &&
			Object.getPrototypeOf(value) !== Object.prototype &&
			Object.getPrototypeOf(value) !== null)
	) {
		throw new QueryInputError('JSONB equality requires finite, acyclic JSON data.');
	}

	ancestors.add(value);

	if (Array.isArray(value)) {
		for (const item of value) {
			assertJsonValue(item, ancestors);
		}
	} else {
		for (const [key, item] of Object.entries(value)) {
			assertExactParameter(key, 'JSONB property name');
			assertJsonValue(item, ancestors);
		}
	}

	ancestors.delete(value);
}

function assertDefinedFilter(
	column: string,
	value: unknown,
	operator = queryOperands(value),
): void {
	if (value === undefined) {
		throw new QueryInputError(
			`WHERE value for ${column} must not be undefined; omit the filter or use null explicitly.`,
		);
	}

	if (!operator) {
		assertScalarOperands(column, 'value', [value]);

		return;
	}

	const operands = Object.entries(operator);

	const unsupported = operands.filter(([key]) => !SUPPORTED_OPERATORS.has(key));

	if (unsupported.length > 0) {
		throw new QueryInputError(
			`Unsupported query operator(s) for ${column}: ${unsupported.map(([key]) => key).join(', ')}. Supported: ${[...SUPPORTED_OPERATORS].join(', ')}.`,
		);
	}

	if (
		!operands.length ||
		(Object.hasOwn(operator, 'isNull') && typeof operator.isNull !== 'boolean')
	) {
		throw new QueryInputError(
			`WHERE operator for ${column} must produce a condition. Use isNull with a boolean.`,
		);
	}

	for (const [key, operand] of operands) {
		if (key === 'in' || key === 'notIn' || key === 'array') {
			if (!Array.isArray(operand)) {
				throw new QueryInputError(`WHERE ${key} operand for ${column} must be an array.`);
			}

			assertDefinedValues(operand);
			assertScalarOperands(column, `${key} values`, operand);
			continue;
		}

		assertDefinedValues([operand]);

		switch (key) {
			case 'eq':
			case 'ne':
				assertScalarOperands(column, `${key} operand`, [operand]);
				break;
			case 'lt':
			case 'lte':
			case 'gt':
			case 'gte':
				assertScalarOperands(
					column,
					`${key} operand`,
					[operand],
					isComparableOperand,
					'a string, number, bigint or Date',
				);
				break;
			case 'ilike':
				assertScalarOperands(
					column,
					'ilike operand',
					[operand],
					(candidate) => typeof candidate === 'string',
					'a string',
				);
				break;
			case 'json':
				assertJsonValue(operand);
				break;
		}
	}
}

function assertWhereObject(where: unknown): asserts where is object {
	if (where === null || typeof where !== 'object' || Array.isArray(where)) {
		throw new QueryInputError('WHERE filters require an object with column names.');
	}

	const prototype = Object.getPrototypeOf(where);

	if (prototype !== Object.prototype && prototype !== null) {
		throw new QueryInputError('WHERE filters require a plain object.');
	}
}

function filterEntries(where: unknown): [string, unknown][] {
	assertWhereObject(where);

	return Object.entries(where);
}

function assertDefinedWhere<TEntity extends object>(where: QueryWhere<TEntity>): void {
	for (const [column, value] of filterEntries(where)) {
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
		clauses.push(buildMembershipFilter(dialect, column, operator.in, params));
	}

	if (operator.notIn !== undefined) {
		clauses.push(buildMembershipFilter(dialect, column, operator.notIn, params, true));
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

	if (operator.json !== undefined) {
		const placeholder = pushParam(dialect, params, JSON.stringify(operator.json));

		clauses.push(`${column} = ${placeholder}::text::jsonb`);
	}

	if (operator.array !== undefined) {
		clauses.push(`${column} = ${pushParam(dialect, params, postgresArrayText(operator.array))}`);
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

	for (const [columnName, filterValue] of filterEntries(where)) {
		const operator = queryOperands(filterValue);

		assertDefinedFilter(columnName, filterValue, operator);

		const column = resolveQualifiedColumn(dialect, tableName, columnName);

		if (operator) {
			clauses.push(...buildOperatorClauses(dialect, column, operator, params));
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

const IDENTIFIER_CHAR = /[A-Za-z0-9_$\u0080-\uffff]/;

const DOLLAR_QUOTE_TAG = /^\$(?:[A-Za-z_\u0080-\uffff][A-Za-z0-9_\u0080-\uffff]*)?\$/;

/** Index just past a quoted or commented region that starts at `start`, or -1 for ordinary text. */
function skipSqlLiteral(sql: string, start: number): number {
	const char = sql[start];

	const startsWord = start === 0 || !IDENTIFIER_CHAR.test(sql[start - 1] ?? '');

	if (char === "'" || char === '"') {
		const escaped =
			char === "'" &&
			(sql[start - 1] === 'E' || sql[start - 1] === 'e') &&
			(start === 1 || !IDENTIFIER_CHAR.test(sql[start - 2] ?? ''));

		for (let index = start + 1; index < sql.length; index += 1) {
			if (escaped && sql[index] === '\\') {
				index += 1;
			} else if (sql[index] === char) {
				if (sql[index + 1] !== char) {
					return index + 1;
				}

				index += 1;
			}
		}

		return sql.length + 1;
	}

	if (char === '-' && sql[start + 1] === '-') {
		const end = sql.indexOf('\n', start);

		return end === -1 ? sql.length : end + 1;
	}

	if (char === '/' && sql[start + 1] === '*') {
		let depth = 0;

		for (let index = start; index < sql.length - 1; index += 1) {
			const pair = sql.slice(index, index + 2);

			if (pair === '/*' || pair === '*/') {
				depth += pair === '/*' ? 1 : -1;
				index += 1;

				if (depth === 0) {
					return index + 1;
				}
			}
		}

		return sql.length + 1;
	}

	const tag = char === '$' && startsWord ? DOLLAR_QUOTE_TAG.exec(sql.slice(start))?.[0] : undefined;

	if (tag) {
		const end = sql.indexOf(tag, start + tag.length);

		return end === -1 ? sql.length + 1 : end + tag.length;
	}

	return -1;
}

/**
 * Renumbers `$n` placeholders of a raw subquery (whereExists, withSubqueryCount) after the
 * parameters bound before it.
 * Quoted strings, quoted identifiers, dollar-quoted text and comments are copied unchanged, and
 * every placeholder must name one of the fragment's own parameters.
 */
function remapExistsSql(sql: string, existsParams: readonly unknown[], params: unknown[]): string {
	if (typeof sql !== 'string' || !Array.isArray(existsParams)) {
		throw new TypeError('A raw subquery requires an SQL string and an array of parameters.');
	}

	for (const value of existsParams) {
		assertExactParameter(value, 'Raw subquery parameter');
	}

	const offset = params.length;

	let output = '';

	let index = 0;

	while (index < sql.length) {
		const end = skipSqlLiteral(sql, index);

		if (end > sql.length) {
			throw new TypeError(
				'Raw subquery SQL has an unterminated quoted string, quoted identifier, dollar quote or comment.',
			);
		}

		if (end !== -1) {
			output += sql.slice(index, end);
			index = end;
			continue;
		}

		const placeholder =
			sql[index] === '$' && (index === 0 || !IDENTIFIER_CHAR.test(sql[index - 1] ?? ''))
				? /^\$(\d+)/.exec(sql.slice(index))
				: null;

		if (!placeholder) {
			output += sql[index];
			index += 1;
			continue;
		}

		const position = Number(placeholder[1]);

		if (!Number.isSafeInteger(position) || position < 1 || position > existsParams.length) {
			throw new RangeError(
				`Raw subquery placeholder $${placeholder[1]} has no parameter; the fragment binds ${existsParams.length}.`,
			);
		}

		output += `$${offset + position}`;
		index += placeholder[0].length;
	}

	params.push(...existsParams);

	return output;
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

	assertWhereObject(where);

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
	// The whole options of the statement arrive here, whatever this function reads of them.
	table.cipher?.check(options);

	const filters = table.cipher
		? table.cipher.filters(options.where, whereNodes)
		: { where: options.where, whereNodes };

	const { clause, params: whereParams } = buildAdvancedWhereClause(
		dialect,
		table.name,
		filters.where,
		filters.whereNodes,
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
	assertWhereObject,
	appendSoftDeleteScope,
	appendWhereParts,
	buildAdvancedWhereClause,
	buildQueryWhereClause,
	buildWhereClause,
	remapExistsSql,
	resolveSoftDeleteColumn,
};
