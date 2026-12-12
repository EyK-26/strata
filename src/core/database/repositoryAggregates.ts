import { withDatabaseErrorHandling } from '@getstrata/core/database/errors';

import { numericAggregateValue, safeAggregateCount, scalarAggregateValue } from './aggregateValues';
import {
	buildCountQuery,
	buildGroupedCountQuery,
	buildGroupedSumQuery,
	buildProjectionQuery,
	qualifyColumn,
} from './query.ts';
import type { ExtendedQueryOptions, RepositoryPorts } from './repositoryPorts.ts';
import type { SqlDialect } from './sqlDialects';
import type {
	NumericAggregateValue,
	QueryOptions,
	QueryWhere,
	ScalarAggregateValue,
} from './types.ts';
import type { WhereNode } from './whereBuilder.ts';

/** Scalar and grouped aggregates: counts, SUM/AVG/MIN/MAX, projections and grouped totals. */

type CountRow = { count: unknown };

type ValueCountRow<TValue> = { value: TValue | null; count: unknown };

export async function countRowsWhere<
	TEntity extends object,
	PrimaryKey extends keyof TEntity & string,
>(
	ports: RepositoryPorts<TEntity, PrimaryKey>,
	where: QueryWhere<TEntity>,
	options: Pick<
		QueryOptions<TEntity>,
		'withTrashed' | 'onlyTrashed' | 'joins' | 'groupBy' | 'having'
	>,
	whereNodes: readonly WhereNode<TEntity>[],
): Promise<number> {
	const dialect = ports.dialect;

	const plan = ports.transformQuery({ ...options, where, whereNodes: [...whereNodes] });

	const { where: filters = {}, whereNodes: nodes = [], ...queryOptions } = plan;

	const { text, params } = buildCountQuery(dialect, ports.table, filters, queryOptions, nodes);

	const [row] = await ports.unsafe<CountRow>(text, params);

	return safeAggregateCount(row?.count);
}

export function aggregateColumn<TEntity extends object, PrimaryKey extends keyof TEntity & string>(
	ports: RepositoryPorts<TEntity, PrimaryKey>,
	fn: 'SUM' | 'AVG',
	column: keyof TEntity & string,
	where: QueryWhere<TEntity>,
): Promise<NumericAggregateValue>;

export function aggregateColumn<TEntity extends object, PrimaryKey extends keyof TEntity & string>(
	ports: RepositoryPorts<TEntity, PrimaryKey>,
	fn: 'MIN' | 'MAX',
	column: keyof TEntity & string,
	where: QueryWhere<TEntity>,
): Promise<ScalarAggregateValue>;

export async function aggregateColumn<
	TEntity extends object,
	PrimaryKey extends keyof TEntity & string,
>(
	ports: RepositoryPorts<TEntity, PrimaryKey>,
	fn: 'SUM' | 'AVG' | 'MIN' | 'MAX',
	column: keyof TEntity & string,
	where: QueryWhere<TEntity>,
): Promise<ScalarAggregateValue> {
	const dialect = ports.dialect;

	const qualifiedColumn = qualifyColumn(dialect, ports.table.name, column);

	const value = await ports.averageExpression(`${fn}(${qualifiedColumn})`, 'value', where, dialect);

	return fn === 'SUM' || fn === 'AVG' ? numericAggregateValue(value) : scalarAggregateValue(value);
}

export async function projectAverage<
	TEntity extends object,
	PrimaryKey extends keyof TEntity & string,
>(
	ports: RepositoryPorts<TEntity, PrimaryKey>,
	expression: string,
	alias: string,
	where: QueryWhere<TEntity>,
	dialect: SqlDialect,
): Promise<ScalarAggregateValue> {
	const { text, params } = buildProjectionQuery(
		dialect,
		ports.table,
		expression,
		alias,
		ports.transformQuery({ where }),
	);

	const [row] = await ports.unsafe<Record<string, unknown>>(text, params);

	return scalarAggregateValue(row?.[alias]);
}

export async function sumRowsBy<
	TEntity extends object,
	PrimaryKey extends keyof TEntity & string,
	K extends keyof TEntity & string,
>(
	ports: RepositoryPorts<TEntity, PrimaryKey>,
	groupColumn: K,
	column: keyof TEntity & string,
	options: ExtendedQueryOptions<TEntity>,
): Promise<Array<{ value: TEntity[K] | null; sum: string | null }>> {
	const dialect = ports.dialect;

	const { whereNodes, ...queryOptions } = ports.transformQuery(options);

	const { text, params } = buildGroupedSumQuery(
		dialect,
		ports.table,
		groupColumn,
		column,
		queryOptions,
		whereNodes ?? [],
	);

	return withDatabaseErrorHandling(() =>
		ports.unsafe<{
			value: TEntity[K] | null;
			sum: string | null;
		}>(text, params),
	);
}

export async function pluckNumbers<
	TEntity extends object,
	PrimaryKey extends keyof TEntity & string,
>(
	ports: RepositoryPorts<TEntity, PrimaryKey>,
	expression: string,
	alias: string,
	options: QueryOptions<TEntity>,
): Promise<NumericAggregateValue[]> {
	const dialect = ports.dialect;

	const { text, params } = buildProjectionQuery(
		dialect,
		ports.table,
		expression,
		alias,
		ports.transformQuery(options),
	);

	const rows = await ports.unsafe<Record<string, unknown>>(text, params);

	return rows.flatMap((row) => {
		const value = row[alias];

		return value === null || value === undefined ? [] : [numericAggregateValue(value)];
	});
}

export async function countRowsGroupedBy<
	TEntity extends object,
	PrimaryKey extends keyof TEntity & string,
	K extends keyof TEntity & string,
>(
	ports: RepositoryPorts<TEntity, PrimaryKey>,
	column: K,
	where: QueryWhere<TEntity>,
): Promise<Array<{ value: TEntity[K] | null; count: number }>> {
	const dialect = ports.dialect;

	const plan = ports.transformQuery({ where });

	const { text, params } = buildGroupedCountQuery(dialect, ports.table, column, plan.where ?? {});

	const rows = await ports.unsafe<ValueCountRow<TEntity[K]>>(text, params);

	return rows.map(({ value, count }) => ({
		value,
		count: safeAggregateCount(count),
	}));
}
