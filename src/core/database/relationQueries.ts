import {
	buildJoinClause,
	buildLimitedRelationQuery,
	buildOrderByClause,
	buildQueryWhereClause,
	qualifyColumn,
	quoteIdentifier,
} from './query.ts';
import { buildInClause } from './queryMembership.ts';
import { assertEagerColumns, EAGER_ROW_NUMBER } from './querySelect.ts';
import type { SqlDialect } from './sqlDialects.ts';
import type { TableDefinition } from './table.ts';
import type { QueryOptions } from './types.ts';

const THROUGH_PARENT_ALIAS = '__through_parent_id';

function buildThroughWhere<TEntity extends object>(
	dialect: SqlDialect,
	table: TableDefinition<TEntity>,
	options: QueryOptions<TEntity>,
	membershipParams: readonly unknown[],
): { text: string; params: unknown[] } {
	const parameters = [...membershipParams];

	const { clause } = buildQueryWhereClause(dialect, table, options, options.whereNodes, parameters);

	return {
		text: clause ? ` AND (${clause.replace(/^ WHERE /, '')})` : '',
		params: parameters.slice(membershipParams.length),
	};
}

function buildHasManyThroughQuery<TEntity extends object>(
	dialect: SqlDialect,
	table: TableDefinition<TEntity>,
	relation: {
		throughTable: string;
		throughDeletedAt?: string;
		firstKey: string;
		secondLocalKey: string;
		secondKey: string;
		throughParentKey?: string;
	},
	parentIds: readonly unknown[],
	options: QueryOptions<TEntity>,
): { text: string; params: unknown[] } {
	if (options.lock) {
		throw new TypeError('Through relations do not support row locks.');
	}

	const throughParentKey = relation.throughParentKey ?? THROUGH_PARENT_ALIAS;

	// PostgreSQL would truncate the returned column name and silently break grouping.
	if (Buffer.byteLength(throughParentKey) > 63) {
		throw new TypeError('Through relation parent keys must be at most 63 bytes.');
	}

	const farTable = table.name;

	const liveThrough = relation.throughDeletedAt
		? ` AND ${qualifyColumn(dialect, relation.throughTable, relation.throughDeletedAt)} IS NULL`
		: '';

	if (options.limit !== undefined || options.offset !== undefined) {
		if (throughParentKey === EAGER_ROW_NUMBER) {
			throw new Error(`Reserved eager relation column: ${throughParentKey}`);
		}

		return buildLimitedRelationQuery(
			dialect,
			table,
			options,
			{ table: relation.throughTable, column: relation.firstKey, ownerAlias: throughParentKey },
			(columns, rank, params) => {
				const membership = buildInClause(
					dialect,
					qualifyColumn(dialect, relation.throughTable, relation.firstKey),
					parentIds,
					params,
				);

				const { clause } = buildQueryWhereClause(
					dialect,
					table,
					options,
					options.whereNodes,
					params,
				);

				const extra = clause ? ` AND (${clause.replace(/^ WHERE /, '')})` : '';

				return `SELECT ${columns}, ${qualifyColumn(dialect, relation.throughTable, relation.firstKey)} AS ${quoteIdentifier(dialect, throughParentKey)}, ${rank} FROM ${quoteIdentifier(dialect, farTable)} INNER JOIN ${quoteIdentifier(dialect, relation.throughTable)} ON ${qualifyColumn(dialect, relation.throughTable, relation.secondLocalKey)} = ${qualifyColumn(dialect, farTable, relation.secondKey)}${liveThrough}${buildJoinClause(dialect, options.joins)} WHERE ${membership}${extra}`;
			},
		);
	}

	assertEagerColumns(table, options.select, [throughParentKey]);

	const columns = table.columns
		.map((column) => `${qualifyColumn(dialect, farTable, column)}`)
		.join(', ');

	const membershipParams: unknown[] = [];

	const membership = buildInClause(
		dialect,
		qualifyColumn(dialect, relation.throughTable, relation.firstKey),
		parentIds,
		membershipParams,
	);

	const { text: extraWhere, params: extraParams } = buildThroughWhere(
		dialect,
		table,
		options,
		membershipParams,
	);

	const sql = `SELECT ${columns}, ${qualifyColumn(dialect, relation.throughTable, relation.firstKey)} AS ${quoteIdentifier(dialect, throughParentKey)} FROM ${quoteIdentifier(dialect, farTable)} INNER JOIN ${quoteIdentifier(dialect, relation.throughTable)} ON ${qualifyColumn(dialect, relation.throughTable, relation.secondLocalKey)} = ${qualifyColumn(dialect, farTable, relation.secondKey)}${liveThrough}${buildJoinClause(dialect, options.joins)} WHERE ${membership}${extraWhere}${buildOrderByClause(dialect, farTable, options.orderBy ?? table.defaultOrderBy)}`;

	return { text: sql, params: [...membershipParams, ...extraParams] };
}

function buildPivotLookupQuery(
	dialect: SqlDialect,
	relation: { pivotTable: string; foreignPivotKey: string },
	parentIds: readonly unknown[],
): { text: string; params: readonly unknown[] } {
	const params: unknown[] = [];

	const membership = buildInClause(
		dialect,
		quoteIdentifier(dialect, relation.foreignPivotKey),
		parentIds,
		params,
	);

	return {
		text: `SELECT * FROM ${quoteIdentifier(dialect, relation.pivotTable)} WHERE ${membership}`,
		params,
	};
}

export { THROUGH_PARENT_ALIAS, buildHasManyThroughQuery, buildPivotLookupQuery };
