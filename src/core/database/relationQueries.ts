import { buildJoinClause, buildOrderByClause } from './queryClauses.ts';
import { buildInClause } from './queryMembership.ts';
import { assertEagerColumns, buildLimitedRelationQuery, EAGER_ROW_NUMBER } from './querySelect.ts';
import { qualifyColumn, quoteIdentifier } from './querySql.ts';
import { buildQueryWhereClause } from './queryWhere.ts';
import type { TableDefinition } from './table.ts';
import type { QueryOptions } from './types.ts';

const THROUGH_PARENT_ALIAS = '__through_parent_id';

function buildThroughWhere<TEntity extends object>(
	table: TableDefinition<TEntity>,
	options: QueryOptions<TEntity>,
	membershipParams: readonly unknown[],
): { text: string; params: unknown[] } {
	const parameters = [...membershipParams];

	const { clause } = buildQueryWhereClause(table, options, options.whereNodes, parameters);

	return {
		text: clause ? ` AND (${clause.replace(/^ WHERE /, '')})` : '',
		params: parameters.slice(membershipParams.length),
	};
}

function buildHasManyThroughQuery<TEntity extends object>(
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
		? ` AND ${qualifyColumn(relation.throughTable, relation.throughDeletedAt)} IS NULL`
		: '';

	if (options.limit !== undefined || options.offset !== undefined) {
		if (throughParentKey === EAGER_ROW_NUMBER) {
			throw new Error(`Reserved eager relation column: ${throughParentKey}`);
		}

		return buildLimitedRelationQuery(
			table,
			options,
			{ table: relation.throughTable, column: relation.firstKey, ownerAlias: throughParentKey },
			(columns, rank, params) => {
				const membership = buildInClause(
					qualifyColumn(relation.throughTable, relation.firstKey),
					parentIds,
					params,
				);

				const { clause } = buildQueryWhereClause(table, options, options.whereNodes, params);

				const extra = clause ? ` AND (${clause.replace(/^ WHERE /, '')})` : '';

				return `SELECT ${columns}, ${qualifyColumn(relation.throughTable, relation.firstKey)} AS ${quoteIdentifier(throughParentKey)}, ${rank} FROM ${quoteIdentifier(farTable)} INNER JOIN ${quoteIdentifier(relation.throughTable)} ON ${qualifyColumn(relation.throughTable, relation.secondLocalKey)} = ${qualifyColumn(farTable, relation.secondKey)}${liveThrough}${buildJoinClause(options.joins)} WHERE ${membership}${extra}`;
			},
		);
	}

	assertEagerColumns(table, options.select, [throughParentKey]);

	const columns = table.columns.map((column) => `${qualifyColumn(farTable, column)}`).join(', ');

	const membershipParams: unknown[] = [];

	const membership = buildInClause(
		qualifyColumn(relation.throughTable, relation.firstKey),
		parentIds,
		membershipParams,
	);

	const { text: extraWhere, params: extraParams } = buildThroughWhere(
		table,
		options,
		membershipParams,
	);

	const sql = `SELECT ${columns}, ${qualifyColumn(relation.throughTable, relation.firstKey)} AS ${quoteIdentifier(throughParentKey)} FROM ${quoteIdentifier(farTable)} INNER JOIN ${quoteIdentifier(relation.throughTable)} ON ${qualifyColumn(relation.throughTable, relation.secondLocalKey)} = ${qualifyColumn(farTable, relation.secondKey)}${liveThrough}${buildJoinClause(options.joins)} WHERE ${membership}${extraWhere}${buildOrderByClause(farTable, options.orderBy ?? table.defaultOrderBy)}`;

	return { text: sql, params: [...membershipParams, ...extraParams] };
}

function buildPivotLookupQuery(
	relation: { pivotTable: string; foreignPivotKey: string },
	parentIds: readonly unknown[],
): { text: string; params: readonly unknown[] } {
	const params: unknown[] = [];

	const membership = buildInClause(quoteIdentifier(relation.foreignPivotKey), parentIds, params);

	return {
		text: `SELECT * FROM ${quoteIdentifier(relation.pivotTable)} WHERE ${membership}`,
		params,
	};
}

export { THROUGH_PARENT_ALIAS, buildHasManyThroughQuery, buildPivotLookupQuery };
