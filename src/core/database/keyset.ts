import type { KeysetColumn, KeysetCursor, KeysetOptions } from '../pagination/index.ts';

import { op } from './queryExpression.ts';
import { normalizeDirection } from './querySql.ts';
import type { TableDefinition } from './table.ts';
import type { QueryFilterValue } from './types.ts';
import type { WhereNode } from './whereBuilder.ts';

const KEYSET_ALIAS_PREFIX = '__strata_keyset_';

function validateKeyset<TEntity extends object, PK extends keyof TEntity & string>(
	table: TableDefinition<TEntity, PK>,
	options: KeysetOptions<TEntity>,
): Array<{ column: KeysetColumn<TEntity>; direction: 'asc' | 'desc' }> {
	if (!Number.isInteger(options.perPage) || options.perPage < 1 || options.perPage > 1000) {
		throw new RangeError('Keyset page size must be between 1 and 1000.');
	}

	if (!Array.isArray(options.orderBy) || options.orderBy.length < 1 || options.orderBy.length > 8) {
		throw new TypeError('Keyset ordering requires between 1 and 8 columns.');
	}

	if (table.columns.some((column) => column.toLowerCase().startsWith(KEYSET_ALIAS_PREFIX))) {
		throw new TypeError('Table columns conflict with reserved keyset aliases.');
	}

	const seen = new Set<string>();

	const order = Array.from(options.orderBy).map((item) => {
		const { column } = item;

		if (!table.columns.includes(column) || seen.has(column)) {
			throw new TypeError('Invalid or duplicate keyset ordering column.');
		}

		seen.add(column);
		const direction: 'asc' | 'desc' = normalizeDirection(item.direction) === 'ASC' ? 'asc' : 'desc';

		return { column, direction };
	});

	if (order.at(-1)?.column !== table.primaryKey) {
		throw new TypeError('Keyset ordering must end with the table primary key.');
	}

	if (options.cursor !== undefined) {
		const cursor = options.cursor;

		if (
			cursor?.version !== 1 ||
			!Array.isArray(cursor.order) ||
			cursor.order.length !== order.length ||
			!Array.isArray(cursor.values) ||
			cursor.values.length !== order.length ||
			Array.from(cursor.order).some(
				(item, i) =>
					!item || item.column !== order[i]?.column || item.direction !== order[i]?.direction,
			) ||
			Array.from(cursor.values).some((value) => typeof value !== 'string' || value.length > 4096)
		) {
			throw new TypeError('Invalid keyset cursor or ordering mismatch.');
		}
	}

	return order;
}

function keysetBoundary<TEntity extends object>(
	order: KeysetCursor['order'],
	cursor?: KeysetCursor,
): WhereNode<TEntity>[] {
	if (!cursor) {
		return [];
	}

	if (order.length > 1 && order.every((item) => item.direction === order[0]?.direction)) {
		// A native row bound lets PostgreSQL seek the compound index at the cursor.
		return [
			{
				kind: 'and',
				compareRow: {
					columns: order.map((item) => item.column),
					operator: order[0]?.direction === 'asc' ? 'gt' : 'lt',
					values: [...cursor.values],
				},
			},
		];
	}

	const branches = order.map((item, i): WhereNode<TEntity> => {
		const where: Partial<Record<string, QueryFilterValue>> = {};

		order.slice(0, i).forEach((prefix, j) => {
			where[prefix.column] = cursor.values[j];
		});
		const value = cursor.values[i];

		if (value === undefined) {
			throw new RangeError('Keyset cursor is missing a boundary value.');
		}

		where[item.column] = item.direction === 'asc' ? op({ gt: value }) : op({ lt: value });

		return { kind: i === 0 ? 'and' : 'or', where };
	});

	return [{ kind: 'and', group: branches }];
}

export { KEYSET_ALIAS_PREFIX, keysetBoundary, validateKeyset };
