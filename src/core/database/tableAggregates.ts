import { withDatabaseErrorHandling } from '@getstrata/core/database/errors';

import { numericAggregateValue, safeAggregateCount, scalarAggregateValue } from './aggregateValues';
import type { TableBinding } from './definitions.ts';
import {
	buildCountQuery,
	buildGroupedCountQuery,
	buildGroupedSumQuery,
	buildProjectionQuery,
	qualifyColumn,
} from './query.ts';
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
	binding: TableBinding<TEntity, PrimaryKey>,
	where: QueryWhere<TEntity>,
	options: Pick<
		QueryOptions<TEntity>,
		'withTrashed' | 'onlyTrashed' | 'joins' | 'groupBy' | 'having'
	>,
	whereNodes: readonly WhereNode<TEntity>[],
): Promise<number> {
	const dialect = binding.dialect;

	const statement = buildCountQuery(dialect, binding.table, where, options, [...whereNodes]);

	const [row] = await binding.session.execute<CountRow>(statement);

	return safeAggregateCount(row?.count);
}

export function aggregateColumn<R extends object, K extends keyof R & string>(
	binding: TableBinding<R, K>,
	fn: 'SUM' | 'AVG',
	column: keyof R & string,
	options: QueryOptions<R>,
): Promise<NumericAggregateValue>;

export function aggregateColumn<R extends object, K extends keyof R & string>(
	binding: TableBinding<R, K>,
	fn: 'MIN' | 'MAX',
	column: keyof R & string,
	options: QueryOptions<R>,
): Promise<ScalarAggregateValue>;

export async function aggregateColumn<R extends object, K extends keyof R & string>(
	binding: TableBinding<R, K>,
	fn: 'SUM' | 'AVG' | 'MIN' | 'MAX',
	column: keyof R & string,
	options: QueryOptions<R>,
): Promise<ScalarAggregateValue> {
	const { dialect, table } = binding;

	const { lock, groupBy, having, where, joins, whereNodes, withTrashed, onlyTrashed } = options;

	if (lock || groupBy || having) {
		throw new TypeError('Scalar aggregates require ungrouped rows and do not support row locks.');
	}

	const qualifiedColumn = qualifyColumn(dialect, table.name, column);

	const value = await projectAverage(binding, `${fn}(${qualifiedColumn})`, 'value', {
		where,
		joins,
		whereNodes,
		withTrashed,
		onlyTrashed,
	});

	return fn === 'SUM' || fn === 'AVG' ? numericAggregateValue(value) : value;
}

export async function projectAverage<R extends object, K extends keyof R & string>(
	binding: TableBinding<R, K>,
	expression: string,
	alias: string,
	options: QueryOptions<R> = {},
): Promise<ScalarAggregateValue> {
	const statement = buildProjectionQuery(
		binding.dialect,
		binding.table,
		expression,
		alias,
		options,
		options.whereNodes,
	);

	const [row] = await binding.session.execute<Record<string, unknown>>(statement);

	return scalarAggregateValue(row?.[alias]);
}

export async function sumRowsBy<
	TEntity extends object,
	PrimaryKey extends keyof TEntity & string,
	K extends keyof TEntity & string,
>(
	binding: TableBinding<TEntity, PrimaryKey>,
	groupColumn: K,
	column: keyof TEntity & string,
	options: QueryOptions<TEntity>,
): Promise<Array<{ value: TEntity[K] | null; sum: string | null }>> {
	const dialect = binding.dialect;

	const { whereNodes, ...queryOptions } = options;

	const statement = buildGroupedSumQuery(
		dialect,
		binding.table,
		groupColumn,
		column,
		queryOptions,
		whereNodes ?? [],
	);

	return withDatabaseErrorHandling(async () => [
		...(await binding.session.execute<{ value: TEntity[K] | null; sum: string | null }>(statement)),
	]);
}

export async function pluckNumbers<
	TEntity extends object,
	PrimaryKey extends keyof TEntity & string,
>(
	binding: TableBinding<TEntity, PrimaryKey>,
	expression: string,
	alias: string,
	options: QueryOptions<TEntity>,
): Promise<NumericAggregateValue[]> {
	const dialect = binding.dialect;

	const statement = buildProjectionQuery(
		dialect,
		binding.table,
		expression,
		alias,
		options,
		options.whereNodes,
	);

	const rows = await binding.session.execute<Record<string, unknown>>(statement);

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
	binding: TableBinding<TEntity, PrimaryKey>,
	column: K,
	options: QueryOptions<TEntity>,
): Promise<Array<{ value: TEntity[K] | null; count: number }>> {
	const dialect = binding.dialect;

	const { where, whereNodes, withTrashed, onlyTrashed, ...rest } = options;

	if (Object.keys(rest).length) {
		throw new TypeError(
			'Grouped counts do not support joins, selection, ordering, pagination, grouping or locks.',
		);
	}

	const statement = buildGroupedCountQuery(
		dialect,
		binding.table,
		column,
		where,
		{ withTrashed, onlyTrashed },
		whereNodes,
	);

	const rows = await binding.session.execute<ValueCountRow<TEntity[K]>>(statement);

	return rows.map(({ value, count }) => ({
		value,
		count: safeAggregateCount(count),
	}));
}
