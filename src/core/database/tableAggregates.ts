import { numericAggregateValue, safeAggregateCount, scalarAggregateValue } from './aggregateValues';
import type { TableBinding } from './definitions.ts';
import { buildCountQuery, buildProjectionQuery } from './querySelect.ts';
import { qualifyColumn } from './querySql.ts';
import type {
	NumericAggregateValue,
	QueryOptions,
	QueryWhere,
	ScalarAggregateValue,
} from './types.ts';
import type { WhereNode } from './whereBuilder.ts';

/** Scalar aggregates: counts and SUM/AVG/MIN/MAX. */

type CountRow = { count: unknown };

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
	const statement = buildCountQuery(binding.table, where, options, [...whereNodes]);

	const [row] = await binding.session.execute<CountRow>(statement);

	return safeAggregateCount(row?.count);
}

export function aggregateColumn<R extends object, K extends keyof R & string>(
	binding: TableBinding<R, K>,
	fn: 'SUM',
	column: keyof R & string,
	options: QueryOptions<R>,
): Promise<NumericAggregateValue>;

export function aggregateColumn<R extends object, K extends keyof R & string>(
	binding: TableBinding<R, K>,
	fn: 'AVG',
	column: keyof R & string,
	options: QueryOptions<R>,
): Promise<NumericAggregateValue | null>;

export function aggregateColumn<R extends object, K extends keyof R & string>(
	binding: TableBinding<R, K>,
	fn: 'MIN' | 'MAX',
	column: keyof R & string,
	options: QueryOptions<R>,
): Promise<ScalarAggregateValue | null>;

/** Over no rows SUM is 0 and the others are null, as for a column that only holds NULL. */
export async function aggregateColumn<R extends object, K extends keyof R & string>(
	binding: TableBinding<R, K>,
	fn: 'SUM' | 'AVG' | 'MIN' | 'MAX',
	column: keyof R & string,
	options: QueryOptions<R>,
): Promise<ScalarAggregateValue | null> {
	const { table } = binding;

	const { lock, groupBy, having, where, joins, whereNodes, withTrashed, onlyTrashed } = options;

	if (lock || groupBy || having) {
		throw new TypeError('Scalar aggregates require ungrouped rows and do not support row locks.');
	}

	table.cipher?.refuse(column, 'aggregate');

	const statement = buildProjectionQuery(
		table,
		`${fn}(${qualifyColumn(table.name, column)})`,
		'value',
		{ where, joins, withTrashed, onlyTrashed },
		whereNodes,
	);

	const [row] = await binding.session.execute<{ value: unknown }>(statement);

	const value = scalarAggregateValue(row?.value);

	if (fn === 'SUM') {
		return numericAggregateValue(value);
	}

	return fn === 'AVG' && value !== null ? numericAggregateValue(value) : value;
}
