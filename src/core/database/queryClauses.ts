import { QueryInputError } from '@getstrata/core/database/errors';

import {
	normalizeDirection,
	qualifyColumn,
	quoteIdentifier,
	resolveQualifiedColumn,
} from './querySql.ts';
import { appendWhereParts } from './queryWhere.ts';
import type { SqlDialect } from './sqlDialects.ts';
import type { TableDefinition } from './table.ts';
import type { QueryJoin, QueryOptions, QueryOrder } from './types.ts';

function isQueryOrder<TEntity>(value: object): value is QueryOrder<TEntity> {
	return 'column' in value;
}

function normalizeOrderBy<TEntity extends object>(
	orderBy?: QueryOptions<TEntity>['orderBy'],
): QueryOrder<TEntity>[] {
	if (!orderBy) {
		return [];
	}

	if (Array.isArray(orderBy)) {
		return orderBy;
	}

	if (isQueryOrder<TEntity>(orderBy)) {
		return [orderBy];
	}

	// Object.entries widens the shorthand's declared column keys to string.
	return (
		Object.entries(orderBy) as Array<[keyof TEntity & string, QueryOrder<TEntity>['direction']]>
	).flatMap(([column, direction]) => (direction === undefined ? [] : [{ column, direction }]));
}

function buildOrderByClause<TEntity extends object>(
	dialect: SqlDialect,
	tableName: string,
	orderBy?: QueryOptions<TEntity>['orderBy'],
): string {
	const parts = normalizeOrderBy(orderBy).map(({ column, direction, nulls }) => {
		if (nulls !== undefined && nulls !== 'first' && nulls !== 'last') {
			throw new TypeError('Invalid null ordering: expected first or last.');
		}

		const reference = resolveQualifiedColumn(dialect, tableName, column);

		const ordered = `${reference} ${normalizeDirection(direction)}`;

		if (nulls === undefined) {
			return ordered;
		}

		return `${ordered} NULLS ${nulls.toUpperCase()}`;
	});

	return parts.length > 0 ? ` ORDER BY ${parts.join(', ')}` : '';
}

function buildGroupByClause<TEntity extends object>(
	dialect: SqlDialect,
	tableName: string,
	groupBy?: QueryOptions<TEntity>['groupBy'],
): string {
	if (!groupBy) {
		return '';
	}

	const columns = (Array.isArray(groupBy) ? groupBy : [groupBy]).map((column) => String(column));

	const parts = columns.map((column) => resolveQualifiedColumn(dialect, tableName, column));

	return parts.length > 0 ? ` GROUP BY ${parts.join(', ')}` : '';
}

function buildHavingClause<TEntity extends object>(
	dialect: SqlDialect,
	tableName: string,
	having: QueryOptions<TEntity>['having'],
	params: unknown[],
): string {
	if (!having) {
		return '';
	}

	const body = appendWhereParts(dialect, tableName, having, params);

	return body.length > 0 ? ` HAVING ${body}` : '';
}

function buildJoinClause(dialect: SqlDialect, joins: readonly QueryJoin[] = []): string {
	return joins
		.map((join) => {
			const joinType = join.type === 'left' ? 'LEFT JOIN' : 'INNER JOIN';

			const onClause = join.on
				.map(
					({ left, right }) =>
						`${qualifyColumn(dialect, left.table, left.column)} = ${qualifyColumn(dialect, right.table, right.column)}`,
				)
				.join(' AND ');

			return ` ${joinType} ${quoteIdentifier(dialect, join.table)} ON ${onClause}`;
		})
		.join('');
}

function buildLimitClause(limit?: number): string {
	if (limit === undefined) {
		return '';
	}

	validateLimit(limit);

	return ` LIMIT ${limit}`;
}

function validateLimit(limit: number): void {
	if (!Number.isSafeInteger(limit) || limit < 0) {
		throw new QueryInputError('Query limit must be a non-negative safe integer.');
	}
}

function capQueryLimit(limit: number | undefined, maximum: number): number {
	validateLimit(maximum);

	if (limit === undefined) {
		return maximum;
	}

	validateLimit(limit);

	return Math.min(limit, maximum);
}

function buildOffsetClause(offset?: number): string {
	if (offset === undefined) {
		return '';
	}

	if (!Number.isSafeInteger(offset) || offset < 0) {
		throw new QueryInputError('Query offset must be a non-negative safe integer.');
	}

	return ` OFFSET ${offset}`;
}

function buildReturningColumns<TEntity extends object>(
	dialect: SqlDialect,
	table: TableDefinition<TEntity>,
): string {
	return table.columns.map((column) => qualifyColumn(dialect, table.name, column)).join(', ');
}

/** Every write path rejects keys that are not declared columns instead of dropping them. */
function assertDeclaredColumns(
	table: { readonly name: string; readonly columns: readonly string[] },
	record: object,
	subject: string,
): void {
	// A set keeps the check linear for wide tables; the column list is read once per call.
	const declared = new Set(table.columns);

	for (const key of Reflect.ownKeys(record)) {
		if (typeof key !== 'string' || !declared.has(key)) {
			throw new TypeError(`${subject} include undeclared column ${String(key)} on ${table.name}.`);
		}
	}
}

function getDefinedColumnEntries<TEntity, PrimaryKey extends keyof TEntity & string>(
	table: TableDefinition<TEntity, PrimaryKey>,
	record: Readonly<Record<string, unknown>>,
	options: { exclude?: readonly (keyof TEntity & string)[] } = {},
): Array<[keyof TEntity & string, unknown]> {
	const excluded = new Set<keyof TEntity & string>(options.exclude ?? []);

	assertDeclaredColumns(table, record, 'Write values');

	return table.columns.flatMap((column) => {
		if (excluded.has(column) || !Object.hasOwn(record, column)) {
			return [];
		}

		const value = record[column];

		if (value === undefined) {
			return [];
		}

		return [[column, value] satisfies [keyof TEntity & string, unknown]];
	});
}

export {
	assertDeclaredColumns,
	buildGroupByClause,
	buildHavingClause,
	buildJoinClause,
	buildLimitClause,
	buildOffsetClause,
	buildOrderByClause,
	buildReturningColumns,
	capQueryLimit,
	normalizeOrderBy,
	getDefinedColumnEntries,
};
