import { textSearchQuery } from './fullText.ts';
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
import { buildInClause } from './queryMembership.ts';
import { pushParam, qualifyColumn, quoteIdentifier } from './querySql.ts';
import { buildQueryWhereClause, remapExistsSql } from './queryWhere.ts';
import type { TableDefinition } from './table.ts';
import type { QueryOptions, QuerySelectItem, QueryWhere } from './types.ts';
import type { WhereNode } from './whereBuilder.ts';

/** Query option under which the limit also takes every row that ties with the last one. */
const WITH_TIES = Symbol('withTies');

function buildSelectList<TEntity extends object>(
	table: TableDefinition<TEntity>,
	select?: QuerySelectItem[],
	params: unknown[] = [],
): string {
	if (!select || select.length === 0) {
		return buildReturningColumns(table);
	}

	return select
		.map((item) => {
			if (item.kind === 'column') {
				const column = qualifyColumn(item.table, item.column);

				return item.as ? `${column} AS ${quoteIdentifier(item.as)}` : column;
			}

			if (item.kind === 'textColumn') {
				const column = qualifyColumn(item.table, item.column);

				return `${column}::text AS ${quoteIdentifier(item.as)}`;
			}

			if (item.kind === 'columnType') {
				const type = `pg_typeof(${qualifyColumn(item.table, item.column)})`;

				return `${type}::text AS ${quoteIdentifier(item.as)}`;
			}

			if (item.kind === 'literalText') {
				return `${pushParam(params, item.value)}::text AS ${quoteIdentifier(item.as)}`;
			}

			if (item.kind === 'subqueryCount') {
				const body = remapExistsSql(item.sql, item.params, params);

				return `(${body}) AS ${quoteIdentifier(item.as)}`;
			}

			const column = qualifyColumn(item.table, item.column);

			const { query, config } = textSearchQuery({ query: item.query, config: item.config });

			const placeholder = pushParam(params, query);

			return `ts_rank(${column}, plainto_tsquery('${config}', ${placeholder})) AS ${quoteIdentifier(item.as)}`;
		})
		.join(', ');
}

function buildSelectLock<TEntity extends object>(
	table: TableDefinition<TEntity>,
	options: QueryOptions<TEntity>,
): string {
	const lock = options.lock;

	if (!lock) {
		return '';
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
		const tables = [table.name, ...(options.joins ?? []).map((join) => join.table)];

		if (!lock.of.length || lock.of.some((name) => !tables.includes(name))) {
			throw new TypeError('Row lock targets must name tables in this query.');
		}

		target = ` OF ${lock.of.map((column) => quoteIdentifier(column)).join(', ')}`;
	}

	const wait =
		lock.wait === 'nowait' ? ' NOWAIT' : lock.wait === 'skipLocked' ? ' SKIP LOCKED' : '';

	return ` FOR ${lock.mode === 'update' ? 'UPDATE' : 'SHARE'}${target}${wait}`;
}

function buildSelectQuery<TEntity extends object>(
	table: TableDefinition<TEntity>,
	options: QueryOptions<TEntity> = {},
	whereNodes: readonly WhereNode<TEntity>[] = [],
): { text: string; params: unknown[] } {
	const params: unknown[] = [];

	const columns = buildSelectList(table, options.select, params);

	const { clause } = buildQueryWhereClause(table, options, whereNodes, params);

	const joins = buildJoinClause(options.joins);

	const groupBy = buildGroupByClause(table.name, options.groupBy);

	const havingClause = buildHavingClause(table.name, options.having, params);

	const orderBy = buildOrderByClause(table.name, options.orderBy ?? table.defaultOrderBy);

	const tied: QueryOptions<TEntity> & { [WITH_TIES]?: true } = options;

	const limit =
		tied[WITH_TIES] && options.limit !== undefined
			? ` FETCH FIRST ${Number(options.limit)} ROWS WITH TIES`
			: buildLimitClause(options.limit);

	const offset = buildOffsetClause(options.offset);

	const lock = buildSelectLock(table, options);

	return {
		text: `SELECT ${columns} FROM ${quoteIdentifier(table.name)}${joins}${clause}${groupBy}${havingClause}${orderBy}${limit}${offset}${lock}`,
		params,
	};
}

const EAGER_ROW_NUMBER = '__strata_eager_row_number';

type RelationPartition = { table: string; column: string; ownerAlias?: string };

type JoinedPivotWindow = RelationPartition & {
	ownerAlias: string;
	pivot: { relatedKey: string; relatedPivotKey: string; parentIds: readonly unknown[] };
};

type RelationWindow = (RelationPartition & { pivot?: never }) | JoinedPivotWindow;

function assertEagerColumns<TEntity extends object>(
	table: TableDefinition<TEntity>,
	select: QuerySelectItem[] | undefined,
	reservedNames: string[],
): void {
	const declared: readonly string[] = table.columns;

	for (const reserved of reservedNames) {
		if (
			declared.includes(reserved) ||
			select?.some(
				(item) => (item.kind === 'column' ? item.as || item.column : item.as) === reserved,
			)
		) {
			throw new Error(`Reserved eager relation column: ${reserved}`);
		}
	}
}

/** Database-side per-owner bounds; never fetch an unbounded batch to slice in JS. */
function buildRelationWindow<TEntity extends object>(
	table: TableDefinition<TEntity>,
	options: QueryOptions<TEntity>,
	partition: RelationPartition,
	source: (ordering: string, params: unknown[]) => string,
): { text: string; params: unknown[] } {
	if (options.lock || options.groupBy?.length || options.having) {
		throw new Error('Limited eager relations do not support row locks, grouping or HAVING.');
	}

	const reserved = partition.ownerAlias
		? [EAGER_ROW_NUMBER, partition.ownerAlias]
		: [EAGER_ROW_NUMBER];

	assertEagerColumns(table, options.select, reserved);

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

	const ordering = buildOrderByClause(table.name, order);

	const params: unknown[] = [];

	const sql = source(ordering, params);

	const offset = options.offset ?? 0;

	const upper =
		options.limit === undefined
			? ''
			: ` AND ${quoteIdentifier(EAGER_ROW_NUMBER)} <= ${offset + options.limit}`;

	return {
		text: `SELECT * FROM (${sql}) AS ${quoteIdentifier('__strata_eager')} WHERE ${quoteIdentifier(EAGER_ROW_NUMBER)} > ${offset}${upper} ORDER BY ${quoteIdentifier(EAGER_ROW_NUMBER)}`,
		params,
	};
}

function buildLimitedRelationQuery<TEntity extends object>(
	table: TableDefinition<TEntity>,
	options: QueryOptions<TEntity>,
	partition: RelationPartition,
	source: (columns: string, rank: string, params: unknown[]) => string,
): { text: string; params: unknown[] } {
	return buildRelationWindow(table, options, partition, (ordering, params) => {
		const columns = buildSelectList(table, options.select, params);

		const rank = `ROW_NUMBER() OVER (PARTITION BY ${qualifyColumn(partition.table, partition.column)}${ordering}) AS ${quoteIdentifier(EAGER_ROW_NUMBER)}`;

		return source(columns, rank, params);
	});
}

function buildLimitedJoinedPivotQuery<TEntity extends object>(
	table: TableDefinition<TEntity>,
	options: QueryOptions<TEntity>,
	partition: JoinedPivotWindow,
): { text: string; params: unknown[] } {
	return buildRelationWindow(table, options, partition, (ordering, params) => {
		const target = '__strata_pivot_target';

		const pivot = '__strata_pivot_membership';

		const key = '__strata_pivot_related_key';

		const ordinal = '__strata_pivot_target_order';

		const occurrence = '__strata_pivot_target_occurrence';

		assertEagerColumns(table, options.select, [key, ordinal, occurrence]);

		const columns = buildReturningColumns(table);

		const output = table.columns.map((column) => qualifyColumn(target, column)).join(', ');

		const { clause } = buildQueryWhereClause(table, options, options.whereNodes, params);

		const relatedKey = qualifyColumn(table.name, partition.pivot.relatedKey);

		const joins = buildJoinClause(options.joins);

		// A user's joins can repeat targets. Keep the first ordered occurrence of each
		// target before bringing in the loader's pivot rows, which represent memberships.
		const orderedTargets = `SELECT ${columns}, ${relatedKey} AS ${quoteIdentifier(key)}, DENSE_RANK() OVER (${ordering.trimStart()}) AS ${quoteIdentifier(ordinal)}, ROW_NUMBER() OVER (PARTITION BY ${relatedKey}${ordering}) AS ${quoteIdentifier(occurrence)} FROM ${quoteIdentifier(table.name)}${joins}${clause}`;

		const owner = qualifyColumn(pivot, partition.column);

		const membership = buildInClause(owner, partition.pivot.parentIds, params);

		const targetOrder = qualifyColumn(target, ordinal);

		const rank = `ROW_NUMBER() OVER (PARTITION BY ${owner} ORDER BY ${targetOrder}) AS ${quoteIdentifier(EAGER_ROW_NUMBER)}`;

		const on = `${qualifyColumn(target, key)} = ${qualifyColumn(pivot, partition.pivot.relatedPivotKey)}`;

		const first = `${qualifyColumn(target, occurrence)} = 1`;

		return `SELECT ${output}, ${owner} AS ${quoteIdentifier(partition.ownerAlias)}, ${rank} FROM (${orderedTargets}) AS ${quoteIdentifier(target)} INNER JOIN ${quoteIdentifier(partition.table)} AS ${quoteIdentifier(pivot)} ON ${on} WHERE ${first} AND ${membership}`;
	});
}

function buildLimitedHasManyQuery<TEntity extends object>(
	table: TableDefinition<TEntity>,
	options: QueryOptions<TEntity>,
	partition: RelationWindow,
): { text: string; params: unknown[] } {
	if (partition.pivot) {
		return buildLimitedJoinedPivotQuery(table, options, partition);
	}

	return buildLimitedRelationQuery(table, options, partition, (columns, rank, params) => {
		const { clause } = buildQueryWhereClause(table, options, options.whereNodes, params);

		const owner = partition.ownerAlias
			? `, ${qualifyColumn(partition.table, partition.column)} AS ${quoteIdentifier(partition.ownerAlias)}`
			: '';

		return `SELECT ${columns}${owner}, ${rank} FROM ${quoteIdentifier(table.name)}${buildJoinClause(options.joins)}${clause}`;
	});
}

function buildCountQuery<TEntity extends object>(
	table: TableDefinition<TEntity>,
	where: QueryWhere<TEntity> = {},
	options: Pick<
		QueryOptions<TEntity>,
		'withTrashed' | 'onlyTrashed' | 'joins' | 'groupBy' | 'having'
	> = {},
	whereNodes: readonly WhereNode<TEntity>[] = [],
): { text: string; params: unknown[] } {
	const params: unknown[] = [];

	const { clause, params: whereParams } = buildQueryWhereClause(
		table,
		{ ...options, where },
		whereNodes,
	);

	params.push(...whereParams);
	const joins = buildJoinClause(options.joins);

	const groupBy = buildGroupByClause(table.name, options.groupBy);

	const having = buildHavingClause(table.name, options.having, params);

	const source = `FROM ${quoteIdentifier(table.name)}${joins}${clause}`;

	return {
		text:
			groupBy || having
				? `SELECT COUNT(*) AS count FROM (SELECT 1 ${source}${groupBy}${having}) AS ${quoteIdentifier('__strata_count')}`
				: `SELECT COUNT(*) AS count ${source}`,
		params,
	};
}

function buildProjectionQuery<TEntity extends object>(
	table: TableDefinition<TEntity>,
	expression: string,
	alias: string,
	options: QueryOptions<TEntity> = {},
	whereNodes: readonly WhereNode<TEntity>[] = [],
): { text: string; params: unknown[] } {
	const params: unknown[] = [];

	const { clause, params: whereParams } = buildQueryWhereClause(table, options, whereNodes);

	params.push(...whereParams);
	const joins = buildJoinClause(options.joins);

	const groupBy = buildGroupByClause(table.name, options.groupBy);

	const orderBy = buildOrderByClause(table.name, options.orderBy);

	const limit = buildLimitClause(options.limit);

	return {
		text: `SELECT ${expression} AS ${quoteIdentifier(alias)} FROM ${quoteIdentifier(table.name)}${joins}${clause}${groupBy}${orderBy}${limit}`,
		params,
	};
}

export {
	EAGER_ROW_NUMBER,
	WITH_TIES,
	assertEagerColumns,
	buildCountQuery,
	buildLimitedHasManyQuery,
	buildLimitedRelationQuery,
	buildProjectionQuery,
	buildSelectQuery,
};
export type { RelationWindow };
