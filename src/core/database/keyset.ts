import type { KeysetColumn, KeysetOptions } from '../pagination/index.ts';

import { normalizeOrderBy } from './queryClauses.ts';
import { op } from './queryExpression.ts';
import { normalizeDirection } from './querySql.ts';
import type { TableDefinition } from './table.ts';
import { keyWhere } from './tablePorts.ts';
import type { QueryOptions, QueryOrder } from './types.ts';
import type { WhereNode } from './whereBuilder.ts';

const KEYSET_ALIAS_PREFIX = '__strata_keyset_';

/** Whether the table declares that a column of its own holds no NULL. The key never does. */
function holdsNoNull<TEntity extends object, PK extends keyof TEntity & string>(
	table: TableDefinition<TEntity, PK>,
	column: string | undefined,
): boolean {
	return column === table.primaryKey || table.notNull?.some((item) => item === column) === true;
}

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
			Array.from(cursor.values).some((value, i) =>
				value === null
					? holdsNoNull(table, order[i]?.column)
					: typeof value !== 'string' || value.length > 4096,
			)
		) {
			throw new TypeError('Invalid keyset cursor or ordering mismatch.');
		}
	}

	return order;
}

interface SeekColumn<TEntity> {
	readonly column: QueryOrder<TEntity>['column'];
	readonly direction: 'asc' | 'desc';
	/** Whether NULLs sort before the values; otherwise they follow them. */
	readonly nullsFirst: boolean;
	/** Whether the table declares that the column holds no NULL. */
	readonly notNull: boolean;
}

/** An order column as the reads that seek past a row see it. */
function seekColumn<TEntity extends object, PK extends keyof TEntity & string>(
	table: TableDefinition<TEntity, PK>,
	column: QueryOrder<TEntity>['column'],
	direction: 'asc' | 'desc',
	nulls?: 'first' | 'last',
): SeekColumn<TEntity> {
	const [name = column, source = table.name] = column.split('.').reverse();

	const own = source === table.name;

	const primary = own && name === table.primaryKey;

	return {
		column: primary ? table.primaryKey : column,
		direction,
		// PostgreSQL sorts NULL above every value. The key has none.
		nullsFirst: primary || (nulls === undefined ? direction === 'desc' : nulls === 'first'),
		notNull: own && holdsNoNull(table, name),
	};
}

/** The requested order, ending with the primary key unless it already names it. */
function seekOrder<TEntity extends object, PK extends keyof TEntity & string>(
	table: TableDefinition<TEntity, PK>,
	options: QueryOptions<TEntity>,
): SeekColumn<TEntity>[] {
	const columns = normalizeOrderBy(options.orderBy ?? table.defaultOrderBy).map(
		({ column, direction, nulls }) =>
			seekColumn(table, column, normalizeDirection(direction) === 'ASC' ? 'asc' : 'desc', nulls),
	);

	return columns.some(({ column }) => column === table.primaryKey)
		? columns
		: [...columns, seekColumn(table, table.primaryKey, 'asc')];
}

/**
 * The rows that sort after the row whose order columns read `values`, as conditions to read in
 * turn. Each bounds the first order column, so that an index on the order seeks to it. NULLs in
 * that column are on one side of its values: crossing to the other side is a condition of its own.
 */
function seekAfter<TEntity extends object>(
	order: readonly SeekColumn<TEntity>[],
	values: readonly (string | null)[],
): WhereNode<TEntity>[] {
	const [first] = order;

	const [start] = values;

	if (!first || start === undefined || values.length !== order.length) {
		throw new RangeError('Keyset cursor is missing a boundary value.');
	}

	const where = (
		column: string,
		value: unknown,
		kind: 'and' | 'or' = 'and',
	): WhereNode<TEntity> => ({
		kind,
		where: keyWhere<TEntity>({ [column]: value }),
	});

	const following: WhereNode<TEntity>[] = [];

	if (start === null ? first.nullsFirst : !first.nullsFirst && !first.notNull) {
		following.push(where(first.column, start === null ? op({ isNull: false }) : null));
	}

	// A native row bound lets PostgreSQL seek the compound index at the cursor. It compares
	// nothing with NULL, so only the first column may hold one.
	if (
		order.length > 1 &&
		order.every(
			(item, i) =>
				item.direction === first.direction &&
				typeof values[i] === 'string' &&
				// A row bound names columns of the read table only.
				!String(item.column).includes('.') &&
				(i === 0 || item.notNull),
		)
	) {
		const row: WhereNode<TEntity> = {
			kind: 'and',
			compareRow: {
				columns: order.map((item) => item.column),
				operator: first.direction === 'asc' ? 'gt' : 'lt',
				values: [...values],
			},
		};

		return [row, ...following];
	}

	const branches = order.flatMap(
		({ column, direction, nullsFirst, notNull }, index): WhereNode<TEntity>[] => {
			const value = values[index];

			const after: WhereNode<TEntity>[] = [];

			if (typeof value !== 'string') {
				if (nullsFirst && index > 0) {
					after.push(where(column, op({ isNull: false }), 'or'));
				}
			} else {
				after.push(
					where(column, direction === 'asc' ? op({ gt: value }) : op({ lt: value }), 'or'),
				);

				if (!nullsFirst && !notNull && index > 0) {
					after.push(where(column, null, 'or'));
				}
			}

			if (after.length === 0) {
				return [];
			}

			const ties = order.slice(0, index).map((tie, i) => where(tie.column, values[i]));

			return [{ kind: 'or', group: [...ties, { kind: 'and', group: after }] }];
		},
	);

	const bound =
		order.length > 1
			? [
					where(
						first.column,
						start === null
							? null
							: first.direction === 'asc'
								? op({ gte: start })
								: op({ lte: start }),
					),
				]
			: [];

	return [{ kind: 'and', group: [...bound, { kind: 'and', group: branches }] }, ...following];
}

export { holdsNoNull, KEYSET_ALIAS_PREFIX, seekAfter, seekColumn, seekOrder, validateKeyset };
