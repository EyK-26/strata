import {
	buildGroupByClause,
	buildHavingClause,
	buildJoinClause,
	buildLimitClause,
	buildOffsetClause,
	buildOrderByClause,
	buildReturningColumns,
	normalizeOrderBy,
} from './queryClauses.ts';
import { pushParam, qualifyColumn, quoteIdentifier } from './querySql.ts';
import { buildQueryWhereClause, remapExistsSql } from './queryWhere.ts';
import type { SqlDialect } from './sqlDialects.ts';
import type { TableDefinition } from './table.ts';
import type { QueryOptions, QuerySelectItem, QueryWhere } from './types.ts';
import type { WhereNode } from './whereBuilder.ts';

function buildSelectList<TEntity extends object>(
	dialect: SqlDialect,
	table: TableDefinition<TEntity>,
	select?: QuerySelectItem[],
	params: unknown[] = [],
): string {
	if (!select || select.length === 0) {
		return buildReturningColumns(dialect, table);
	}

	return select
		.map((item) => {
			if (item.kind === 'column') {
				const column = qualifyColumn(dialect, item.table, item.column);

				return item.as ? `${column} AS ${quoteIdentifier(dialect, item.as)}` : column;
			}

			if (item.kind === 'textColumn') {
				const column = qualifyColumn(dialect, item.table, item.column);

				// SQLite's ordinary REAL-to-TEXT cast rounds to 15 significant digits.
				const text =
					dialect.driver === 'sqlite'
						? `CASE WHEN typeof(${column}) = 'real' THEN printf('%!.26g', ${column}) ELSE ${dialect.castToText(column)} END`
						: dialect.castToText(column);

				return `${text} AS ${quoteIdentifier(dialect, item.as)}`;
			}

			if (item.kind === 'literalText') {
				return `${dialect.castToText(pushParam(dialect, params, item.value))} AS ${quoteIdentifier(dialect, item.as)}`;
			}

			if (item.kind === 'subqueryCount') {
				const body = remapExistsSql(item.sql, item.params, params);

				return `(${body}) AS ${quoteIdentifier(dialect, item.as)}`;
			}

			const column = qualifyColumn(dialect, item.table, item.column);

			const placeholder = pushParam(dialect, params, item.query);

			return `ts_rank(${column}, plainto_tsquery('english', ${placeholder})) AS ${quoteIdentifier(dialect, item.as)}`;
		})
		.join(', ');
}

function buildSelectLock<TEntity extends object>(
	dialect: SqlDialect,
	table: TableDefinition<TEntity>,
	options: QueryOptions<TEntity>,
): string {
	const lock = options.lock;

	if (!lock) {
		return '';
	}

	const driver = dialect.driver;

	if (driver === 'sqlite') {
		throw new Error('Row locks are not supported on SQLite; use an explicit write transaction.');
	}

	if (lock.mode !== 'update' && lock.mode !== 'share') {
		throw new TypeError('Invalid row lock mode.');
	}

	if (lock.wait !== undefined && !['wait', 'nowait', 'skipLocked'].includes(lock.wait)) {
		throw new TypeError('Invalid row lock wait policy.');
	}

	if (options.groupBy || options.having) {
		throw new Error('Row locks cannot be combined with grouped/aggregate queries.');
	}

	let target = '';

	if (lock.of !== undefined) {
		if (driver !== 'pgsql') {
			throw new Error('Row lock targets are supported only on PostgreSQL.');
		}

		const tables = [table.name, ...(options.joins ?? []).map((join) => join.table)];

		if (!lock.of.length || lock.of.some((name) => !tables.includes(name))) {
			throw new TypeError('Row lock targets must name tables in this query.');
		}

		target = ` OF ${lock.of.map((column) => quoteIdentifier(dialect, column)).join(', ')}`;
	}

	const wait =
		lock.wait === 'nowait' ? ' NOWAIT' : lock.wait === 'skipLocked' ? ' SKIP LOCKED' : '';

	return ` FOR ${lock.mode === 'update' ? 'UPDATE' : 'SHARE'}${target}${wait}`;
}

function buildSelectQuery<TEntity extends object>(
	dialect: SqlDialect,
	table: TableDefinition<TEntity>,
	options: QueryOptions<TEntity> = {},
	whereNodes: readonly WhereNode<TEntity>[] = [],
): { text: string; params: unknown[] } {
	const params: unknown[] = [];

	const columns = buildSelectList(dialect, table, options.select, params);

	const { clause } = buildQueryWhereClause(dialect, table, options, whereNodes, params);

	const joins = buildJoinClause(dialect, options.joins);

	const groupBy = buildGroupByClause(dialect, table.name, options.groupBy);

	const havingClause = buildHavingClause(dialect, table.name, options.having, params);

	const orderBy = buildOrderByClause(dialect, table.name, options.orderBy ?? table.defaultOrderBy);

	const limit = buildLimitClause(options.limit);

	const offset = buildOffsetClause(options.offset);

	const lock = buildSelectLock(dialect, table, options);

	return {
		text: `SELECT ${columns} FROM ${quoteIdentifier(dialect, table.name)}${joins}${clause}${groupBy}${havingClause}${orderBy}${limit}${offset}${lock}`,
		params,
	};
}

const EAGER_ROW_NUMBER = '__strata_eager_row_number';

/** Database-side per-owner bounds; never fetch an unbounded batch to slice in JS. */
function buildLimitedRelationQuery<TEntity extends object>(
	dialect: SqlDialect,
	table: TableDefinition<TEntity>,
	options: QueryOptions<TEntity>,
	partition: { table: string; column: string },
	source: (columns: string, rank: string, params: unknown[]) => string,
): { text: string; params: unknown[] } {
	if (options.lock || options.groupBy?.length || options.having) {
		throw new Error('Limited eager relations do not support row locks, grouping or HAVING.');
	}

	const declared: readonly string[] = table.columns;

	if (
		declared.includes(EAGER_ROW_NUMBER) ||
		options.select?.some((item) => 'as' in item && item.as === EAGER_ROW_NUMBER)
	) {
		throw new Error(`Reserved eager relation column: ${EAGER_ROW_NUMBER}`);
	}

	buildLimitClause(options.limit);
	buildOffsetClause(options.offset);

	if (!Number.isSafeInteger((options.offset ?? 0) + (options.limit ?? 0))) {
		throw new Error('Limited eager relation bounds must fit a safe integer.');
	}

	const order = [...normalizeOrderBy(options.orderBy ?? table.defaultOrderBy)];

	if (
		!order.some(
			(item) =>
				item.column === table.primaryKey || item.column === `${table.name}.${table.primaryKey}`,
		)
	) {
		order.push({ column: table.primaryKey, direction: 'ASC' });
	}

	const ordering = buildOrderByClause(dialect, table.name, order);

	const params: unknown[] = [];

	const columns = buildSelectList(dialect, table, options.select, params);

	const rank = `ROW_NUMBER() OVER (PARTITION BY ${qualifyColumn(dialect, partition.table, partition.column)}${ordering}) AS ${quoteIdentifier(dialect, EAGER_ROW_NUMBER)}`;

	const sql = source(columns, rank, params);

	const offset = options.offset ?? 0;

	const upper =
		options.limit === undefined
			? ''
			: ` AND ${quoteIdentifier(dialect, EAGER_ROW_NUMBER)} <= ${offset + options.limit}`;

	return {
		text: `SELECT * FROM (${sql}) AS ${quoteIdentifier(dialect, '__strata_eager')} WHERE ${quoteIdentifier(dialect, EAGER_ROW_NUMBER)} > ${offset}${upper} ORDER BY ${quoteIdentifier(dialect, EAGER_ROW_NUMBER)}`,
		params,
	};
}

function buildLimitedHasManyQuery<TEntity extends object>(
	dialect: SqlDialect,
	table: TableDefinition<TEntity>,
	options: QueryOptions<TEntity>,
	partition: { table: string; column: string; ownerAlias?: string },
): { text: string; params: unknown[] } {
	return buildLimitedRelationQuery(dialect, table, options, partition, (columns, rank, params) => {
		const { clause } = buildQueryWhereClause(dialect, table, options, options.whereNodes, params);

		const owner = partition.ownerAlias
			? `, ${qualifyColumn(dialect, partition.table, partition.column)} AS ${quoteIdentifier(dialect, partition.ownerAlias)}`
			: '';

		return `SELECT ${columns}${owner}, ${rank} FROM ${quoteIdentifier(dialect, table.name)}${buildJoinClause(dialect, options.joins)}${clause}`;
	});
}

function buildCountQuery<TEntity extends object>(
	dialect: SqlDialect,
	table: TableDefinition<TEntity>,
	where: QueryWhere<TEntity> = {},
	options: Pick<QueryOptions<TEntity>, 'withTrashed' | 'onlyTrashed' | 'joins' | 'groupBy'> = {},
	whereNodes: readonly WhereNode<TEntity>[] = [],
): { text: string; params: unknown[] } {
	const params: unknown[] = [];

	const { clause, params: whereParams } = buildQueryWhereClause(
		dialect,
		table,
		{
			where,
			withTrashed: options.withTrashed,
			onlyTrashed: options.onlyTrashed,
		},
		whereNodes,
	);

	params.push(...whereParams);
	const joins = buildJoinClause(dialect, options.joins);

	const groupBy = buildGroupByClause(dialect, table.name, options.groupBy);

	return {
		text: `SELECT COUNT(*) AS count FROM ${quoteIdentifier(dialect, table.name)}${joins}${clause}${groupBy}`,
		params,
	};
}

function buildProjectionQuery<TEntity extends object>(
	dialect: SqlDialect,
	table: TableDefinition<TEntity>,
	expression: string,
	alias: string,
	options: QueryOptions<TEntity> = {},
	whereNodes: readonly WhereNode<TEntity>[] = [],
): { text: string; params: unknown[] } {
	assertSafeProjectionExpression(expression, dialect);
	const params: unknown[] = [];

	const { clause, params: whereParams } = buildQueryWhereClause(
		dialect,
		table,
		options,
		whereNodes,
	);

	params.push(...whereParams);
	const joins = buildJoinClause(dialect, options.joins);

	const groupBy = buildGroupByClause(dialect, table.name, options.groupBy);

	const orderBy = buildOrderByClause(dialect, table.name, options.orderBy);

	const limit = buildLimitClause(options.limit);

	return {
		text: `SELECT ${expression} AS ${quoteIdentifier(dialect, alias)} FROM ${quoteIdentifier(dialect, table.name)}${joins}${clause}${groupBy}${orderBy}${limit}`,
		params,
	};
}

type IdentifierQuoting = Pick<SqlDialect, 'quoteIdentifier'>;

/** Historical default for callers that validate without naming a dialect. */
const DOUBLE_QUOTED_IDENTIFIERS: IdentifierQuoting = Object.freeze({
	quoteIdentifier: (identifier: string) => `"${identifier}"`,
});

const safeProjectionPatterns = new WeakMap<IdentifierQuoting, RegExp>();

function escapeRegExp(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Derives the accepted projection grammar from the dialect's own identifier quoting,
 * so every engine (double quotes, backticks, future dialects) validates the
 * expressions the framework itself compiles for it.
 */
function safeProjectionPattern(dialect: IdentifierQuoting): RegExp {
	const cached = safeProjectionPatterns.get(dialect);

	if (cached) {
		return cached;
	}

	const sentinel = 'x';

	const quoted = dialect.quoteIdentifier(sentinel);

	const sentinelAt = quoted.indexOf(sentinel);

	const open = escapeRegExp(quoted.slice(0, sentinelAt));

	const close = escapeRegExp(quoted.slice(sentinelAt + sentinel.length));

	const identifier = `${open}\\w+${close}`;

	const column = `${identifier}(?:\\.${identifier})?`;

	const pattern = new RegExp(`^(COUNT\\(\\*\\)|${column}|(?:AVG|SUM|MIN|MAX)\\(${column}\\))$`);

	safeProjectionPatterns.set(dialect, pattern);

	return pattern;
}

/** Validates a projection against `dialect` quoting; double-quoted identifiers when omitted. */
function assertSafeProjectionExpression(
	expression: string,
	dialect: IdentifierQuoting = DOUBLE_QUOTED_IDENTIFIERS,
): void {
	if (!safeProjectionPattern(dialect).test(expression.trim())) {
		throw new Error(`Unsafe projection expression: ${expression}`);
	}
}

/** Fixed aliases and textual totals avoid driver-dependent JavaScript precision loss. */
function buildGroupedSumQuery<TEntity extends object, K extends keyof TEntity & string>(
	dialect: SqlDialect,
	table: TableDefinition<TEntity>,
	groupColumn: K,
	column: keyof TEntity & string,
	options: QueryOptions<TEntity> = {},
	whereNodes: readonly WhereNode<TEntity>[] = options.whereNodes ?? [],
): { text: string; params: unknown[] } {
	if (!table.columns.includes(groupColumn) || !table.columns.includes(column)) {
		throw new TypeError('Grouped sums require declared columns.');
	}

	for (const key of Object.keys(options)) {
		if (!['where', 'whereNodes', 'withTrashed', 'onlyTrashed'].includes(key)) {
			throw new TypeError(
				'Grouped sums do not support joins, selection, ordering, pagination, grouping or locks.',
			);
		}
	}

	const group = qualifyColumn(dialect, table.name, groupColumn);

	const total = dialect.castToText(`SUM(${qualifyColumn(dialect, table.name, column)})`);

	const { clause, params } = buildQueryWhereClause(dialect, table, options, whereNodes);

	return {
		text: `SELECT ${group} AS ${quoteIdentifier(dialect, 'value')}, ${total} AS ${quoteIdentifier(dialect, 'sum')} FROM ${quoteIdentifier(dialect, table.name)}${clause} GROUP BY ${group} ORDER BY ${group} ASC`,
		params,
	};
}

function buildGroupedCountQuery<TEntity extends object, K extends keyof TEntity & string>(
	dialect: SqlDialect,
	table: TableDefinition<TEntity>,
	column: K,
	where: QueryWhere<TEntity> = {},
	options: Pick<QueryOptions<TEntity>, 'withTrashed' | 'onlyTrashed'> = {},
): { text: string; params: unknown[] } {
	const qualifiedColumn = qualifyColumn(dialect, table.name, column);

	const { clause, params } = buildQueryWhereClause(dialect, table, {
		where,
		...options,
	});

	return {
		text: `SELECT ${qualifiedColumn} AS ${quoteIdentifier(dialect, 'value')}, COUNT(*) AS ${quoteIdentifier(dialect, 'count')} FROM ${quoteIdentifier(dialect, table.name)}${clause} GROUP BY ${qualifiedColumn} ORDER BY ${qualifiedColumn} ASC`,
		params,
	};
}

export {
	EAGER_ROW_NUMBER,
	assertSafeProjectionExpression,
	buildCountQuery,
	buildGroupedCountQuery,
	buildGroupedSumQuery,
	buildLimitedHasManyQuery,
	buildLimitedRelationQuery,
	buildProjectionQuery,
	buildSelectQuery,
};
