import type { KeysetCursor, KeysetOptions } from '../pagination/index.ts';
import {
	buildPaginationMeta,
	type CursorPaginatedResult,
	type PaginatedResult,
} from '../pagination/index.ts';

import { numericAggregateValue, safeAggregateCount } from './aggregateValues';
import type { TableBinding } from './definitions.ts';
import { QueryInputError, withDatabaseErrorHandling } from './errors';
import {
	holdsNoNull,
	KEYSET_ALIAS_PREFIX,
	seekAfter,
	seekColumn,
	seekOrder,
	validateKeyset,
} from './keyset.ts';
import { buildLimitedHasManyQuery, buildSelectQuery, EAGER_ROW_NUMBER } from './query.ts';
import { capQueryLimit } from './queryClauses.ts';
import { assertIdentifierValue, op } from './queryExpression.ts';
import { WITH_TIES } from './querySelect.ts';
import { attachNested } from './relationPlan.ts';
import { countRowsWhere } from './tableAggregates.ts';
import {
	type ErrorFactory,
	keyWhere,
	openRow,
	openStored,
	RELATION_WINDOW,
	type RelationWindowOptions,
} from './tablePorts.ts';
import type { QueryOptions, QueryWhere } from './types.ts';
import type { WhereNode } from './whereBuilder.ts';

/** Row reads and pagination: findAll, count, offset/cursor/keyset pages and chunking. */

export async function findRowByIdOrThrow<
	TEntity extends object,
	PrimaryKey extends keyof TEntity & string,
>(
	binding: TableBinding<TEntity, PrimaryKey>,
	id: TEntity[PrimaryKey],
	errorFactory: ErrorFactory<TEntity[PrimaryKey]> | undefined,
	options: QueryOptions<TEntity>,
): Promise<TEntity> {
	const record = await findRowById(binding, id, options);

	if (record) {
		return record;
	}

	throw errorFactory?.(id) ?? new Error(`${binding.table.name} ${String(id)} was not found.`);
}

export async function findRowById<R extends object, K extends keyof R & string>(
	binding: TableBinding<R, K>,
	id: R[K],
	options: QueryOptions<R>,
): Promise<R | null> {
	assertIdentifierValue(id);
	const [record] = await findAllRows(binding, {
		...restrictRows(options, keyWhere<R>({ [binding.table.primaryKey]: id })),
		limit: capQueryLimit(options.limit, 1),
	});

	return record ?? null;
}

function restrictRows<R extends object>(
	options: QueryOptions<R>,
	keyFilter: QueryWhere<R>,
): QueryOptions<R> {
	const { where, whereNodes = [], ...rest } = options;

	const filters: WhereNode<R>[] = [];

	if (where && Object.keys(where).length) {
		filters.push({ kind: 'and', where });
	}

	filters.push(...whereNodes);

	return {
		...rest,
		where: keyFilter,
		whereNodes: [{ kind: 'and', group: filters }],
	};
}

export function findRowsWhere<R extends object, K extends keyof R & string>(
	binding: TableBinding<R, K>,
	where: QueryWhere<R>,
	options: Omit<QueryOptions<R>, 'where'>,
): Promise<R[]> {
	return findAllRows(binding, restrictRows(options, where));
}

export async function countRows<TEntity extends object, PrimaryKey extends keyof TEntity & string>(
	binding: TableBinding<TEntity, PrimaryKey>,
	options: QueryOptions<TEntity>,
): Promise<number> {
	if (options.lock) {
		throw new Error('Row locks require a row selection, not count().');
	}

	const { whereNodes, where, ...rest } = options;

	return await countRowsWhere(binding, where ?? {}, rest, whereNodes ?? []);
}

function assertLockSession<R extends object, K extends keyof R & string>(
	binding: TableBinding<R, K>,
	options: QueryOptions<R>,
): void {
	if (options.lock && !('requestRollback' in binding.session)) {
		throw new Error('Row locks require an explicit transaction session.');
	}
}

/**
 * PostgreSQL's plan for the row selection these options describe. `analyze` runs the query, in a
 * transaction that is rolled back so that nothing a function in it wrote survives, and is refused
 * for a locking read.
 */
export async function explainRows<
	TEntity extends object,
	PrimaryKey extends keyof TEntity & string,
>(
	binding: TableBinding<TEntity, PrimaryKey>,
	options: QueryOptions<TEntity> & { readonly whereNodes?: WhereNode<TEntity>[] },
	analyze: boolean,
): Promise<string> {
	return await withDatabaseErrorHandling(async () => {
		if (analyze && options.lock) {
			throw new Error('explain({ analyze: true }) runs the query and accepts only a plain read.');
		}

		const { whereNodes, ...queryOptions } = options;

		const select = buildSelectQuery(binding.table, queryOptions, whereNodes ?? []);

		const statement = {
			text: `EXPLAIN ${analyze ? '(ANALYZE) ' : ''}${select.text}`,
			params: select.params,
		};

		const plan = analyze
			? await binding.session.transaction(async (transaction) => {
					const rows = await transaction.execute<Record<string, string>>(statement);

					// The query ran: whatever a function in it wrote is undone.
					transaction.requestRollback();

					return rows;
				})
			: await binding.session.execute<Record<string, string>>(statement);

		return plan.map((row) => row['QUERY PLAN']).join('\n');
	});
}

export async function findAllRows<
	TEntity extends object,
	PrimaryKey extends keyof TEntity & string,
>(binding: TableBinding<TEntity, PrimaryKey>, options: QueryOptions<TEntity>): Promise<TEntity[]> {
	// An undecryptable value is reported by its row id, so a projection reads the key too.
	const addedKey =
		binding.table.cipher &&
		options.select?.some(
			(item) => 'column' in item && binding.table.cipher?.columns.has(item.column),
		) &&
		!options.select.some((item) => 'column' in item && item.column === binding.table.primaryKey) &&
		!options.groupBy
			? binding.table.primaryKey
			: undefined;

	const read: typeof options =
		addedKey === undefined
			? options
			: {
					...options,
					select: [
						...(options.select ?? []),
						{ kind: 'column', table: binding.table.name, column: addedKey },
					],
				};

	return await withDatabaseErrorHandling(async () => {
		assertLockSession(binding, options);

		// Relation loaders carry the per-owner window as optional symbol metadata.
		const windowed: RelationWindowOptions<TEntity> = read;

		const { whereNodes, [RELATION_WINDOW]: relationWindow, ...queryOptions } = windowed;

		const statement = relationWindow
			? buildLimitedHasManyQuery(binding.table, { ...queryOptions, whereNodes }, relationWindow)
			: buildSelectQuery(binding.table, queryOptions, whereNodes ?? []);

		// Compile first so an empty result still goes through query input validation.
		if (queryOptions.limit === 0) {
			return [];
		}

		const rows = await binding.session.execute<TEntity & Record<string, unknown>>(statement);

		if (relationWindow) {
			for (const row of rows) {
				delete row[EAGER_ROW_NUMBER];
			}
		}

		const counts = queryOptions.select?.filter((item) => item.kind === 'subqueryCount') ?? [];

		return attachNested(
			options,
			rows.map((row) => {
				const projected: Record<string, unknown> = row;

				for (const { as, result } of counts) {
					if (result === 'numeric') {
						if (projected[as] !== null) {
							projected[as] = numericAggregateValue(projected[as]);
						}
					} else if (result !== 'boolean') {
						projected[as] = safeAggregateCount(projected[as]);
					}
				}

				const hydrated = openStored(binding, row);

				if (addedKey !== undefined) {
					Reflect.deleteProperty(hydrated, addedKey);
				}

				return hydrated;
			}),
		);
	});
}

function paginationOffset(page: number, perPage: number): number {
	if (!Number.isSafeInteger(page) || page < 1) {
		throw new RangeError('Page must be a positive safe integer.');
	}

	if (!Number.isSafeInteger(perPage) || perPage < 1 || perPage > 1000) {
		throw new RangeError('Page size must be an integer between 1 and 1000.');
	}

	const offset = (page - 1) * perPage;

	if (!Number.isSafeInteger(offset)) {
		throw new RangeError('Page offset must fit a safe integer.');
	}

	return offset;
}

export async function paginateRows<
	TEntity extends object,
	PrimaryKey extends keyof TEntity & string,
>(
	binding: TableBinding<TEntity, PrimaryKey>,
	options: {
		page: number;
		perPage: number;
	} & QueryOptions<TEntity>,
): Promise<PaginatedResult<TEntity>> {
	const { whereNodes, where = {}, page, perPage, offset: base = 0, ...queryOptions } = options;

	const pageOffset = paginationOffset(page, perPage);

	// Admission must not depend on the result of the preliminary count.
	assertLockSession(binding, options);

	if (!Number.isSafeInteger(base) || base < 0) {
		throw new QueryInputError('Query offset must be a non-negative safe integer.');
	}

	const offset = base + pageOffset;

	if (!Number.isSafeInteger(offset)) {
		throw new RangeError('Page offset must fit a safe integer.');
	}

	const windowSize = capQueryLimit(options.limit, Number.MAX_SAFE_INTEGER);

	const pageOptions = {
		...queryOptions,
		where,
		whereNodes,
		limit: Math.min(perPage, Math.max(0, windowSize - pageOffset)),
		offset,
	};

	if (windowSize === 0) {
		// Preserve validation, including session locks, without counting or loading a page.
		const data = await findAllRows(binding, pageOptions);

		return { data, meta: buildPaginationMeta({ page, perPage, total: 0 }) };
	}

	const countOptions = {
		withTrashed: options.withTrashed,
		onlyTrashed: options.onlyTrashed,
		joins: options.joins,
		groupBy: options.groupBy,
		having: options.having,
	};

	const count = await countRowsWhere(binding, where, countOptions, whereNodes ?? []);

	const total = Math.min(windowSize, Math.max(0, count - base));

	const meta = buildPaginationMeta({ page, perPage, total });

	// Even an exhausted window must compile and validate the requested row selection.
	const data = await findAllRows(binding, total ? pageOptions : { ...pageOptions, limit: 0 });

	return {
		data,
		meta,
	};
}

/** The first `limit` rows of the conditions, read in turn, that also pass the filters. */
async function findRowsAfter<R extends object, K extends keyof R & string>(
	binding: TableBinding<R, K>,
	options: QueryOptions<R>,
	filters: WhereNode<R>[],
	conditions: readonly WhereNode<R>[],
	limit: number,
): Promise<R[]> {
	let rows: R[] = [];

	for (const condition of conditions) {
		rows = rows.concat(
			await findAllRows(binding, {
				...options,
				whereNodes: [{ kind: 'and', group: filters }, condition],
				limit: limit - rows.length,
			}),
		);

		if (rows.length >= limit) {
			break;
		}
	}

	return rows;
}

/**
 * One bounded batch at a time; a consumer break admits no subsequent query. Each batch seeks past
 * the last row of the one before it, so rows the consumer deletes or takes out of the filter shift
 * nothing; a row whose order columns it writes can be visited again. The batch that reaches or
 * leaves the NULLs of the first order column takes a second statement.
 *
 * A join can repeat the key, so a joined batch also takes the rows that tie with its last one.
 */
export async function* iterateRowChunks<
	TEntity extends object,
	PrimaryKey extends keyof TEntity & string,
>(
	binding: TableBinding<TEntity, PrimaryKey>,
	count: number,
	options: QueryOptions<TEntity>,
): AsyncGenerator<TEntity[]> {
	if (!Number.isSafeInteger(count) || count <= 0) {
		throw new Error('Chunk size must be a positive integer.');
	}

	for (const value of [options.limit, options.offset]) {
		if (value !== undefined && (!Number.isSafeInteger(value) || value < 0)) {
			throw new Error('Chunk limits and offsets must be non-negative safe integers.');
		}
	}

	const { table } = binding;

	const key = table.primaryKey;

	if (options.groupBy || options.having) {
		throw new TypeError('Chunked reads require ungrouped rows with their primary key.');
	}

	if (
		options.select?.length &&
		!options.select.some(
			(item) =>
				item.kind === 'column' &&
				item.column === key &&
				item.table === table.name &&
				(!item.as || item.as === key),
		)
	) {
		throw new TypeError('Chunked reads require the selected primary key.');
	}

	// PostgreSQL has no batch that keeps ties together and skips locked rows.
	if (options.joins?.length && options.lock?.wait === 'skipLocked') {
		throw new TypeError('A joined chunked read cannot skip locked rows.');
	}

	const order = seekOrder(table, options);

	// Order columns are read as exact text: a hydrated value can lose precision.
	const texts = order.map(({ column }, index) => {
		const [name = column, source = table.name] = column.split('.').reverse();

		return {
			kind: 'textColumn' as const,
			table: source,
			column: name,
			as: `${KEYSET_ALIAS_PREFIX}${index}`,
		};
	});

	const types = texts.map((text) => ({
		...text,
		kind: 'columnType' as const,
		as: `${text.as}_type`,
	}));

	const extra = [...texts, ...types];

	const columns = options.select?.length
		? options.select
		: table.columns.map((column) => ({ kind: 'column' as const, table: table.name, column }));

	const { where, whereNodes = [], limit, offset, ...rest } = options;

	const filters: WhereNode<TEntity>[] =
		where && Object.keys(where).length ? [{ kind: 'and', where }, ...whereNodes] : whereNodes;

	const read: QueryOptions<TEntity> & { [WITH_TIES]?: true } = {
		...rest,
		// NULLS is named only against PostgreSQL's default: the clause must match a plain index.
		orderBy: order.map(({ column, direction, nullsFirst }) => ({
			column,
			direction,
			...(column === key || nullsFirst === (direction === 'desc')
				? {}
				: { nulls: nullsFirst ? ('first' as const) : ('last' as const) }),
		})),
		...(options.joins?.length ? { [WITH_TIES]: true as const } : {}),
	};

	let remaining = limit ?? Infinity;

	let after: readonly (string | null)[] | undefined;

	do {
		const size = Math.min(count, remaining);

		// The first batch tells the types.
		const select = [...columns, ...(after ? texts : extra)];

		const found = after
			? await findRowsAfter(
					binding,
					{ ...read, select },
					filters,
					seekAfter<TEntity>(order, after),
					size,
				)
			: await findAllRows(binding, {
					...read,
					select,
					whereNodes: filters,
					offset,
					limit: size,
				});

		// Ties can carry a joined batch past the overall limit.
		const batch = found.length > remaining ? found.slice(0, remaining) : found;

		const last = batch.at(-1);

		if (!last) {
			return;
		}

		const marker = openRow(last);

		// pg_typeof names a `json` column too, which PostgreSQL cannot order at all.
		if (types.some(({ as }) => marker[as] === 'jsonb')) {
			throw new TypeError('Chunked reads cannot order by a JSON column.');
		}

		after = texts.map(({ as }, index) => {
			const value = marker[as];

			if (typeof value === 'string') {
				return value;
			}

			if (order[index]?.column === key) {
				throw new TypeError('Chunked reads require a primary key value in every row.');
			}

			return null;
		});

		yield batch.map((row) => {
			const record = openRow(row);

			for (const { as } of extra) {
				delete record[as];
			}

			return record;
		});

		if (found.length < size) {
			return;
		}

		remaining -= found.length;
	} while (remaining > 0);
}

export async function chunkRows<TEntity extends object, PrimaryKey extends keyof TEntity & string>(
	binding: TableBinding<TEntity, PrimaryKey>,
	count: number,
	// biome-ignore lint/suspicious/noConfusingVoidType: callbacks may return nothing to keep going.
	callback: (rows: TEntity[]) => Promise<boolean | void>,
	options: QueryOptions<TEntity>,
): Promise<void> {
	for await (const rows of iterateRowChunks(binding, count, options)) {
		if ((await callback(rows)) === false) {
			return;
		}
	}
}

export async function cursorPaginateRows<
	TEntity extends object,
	PrimaryKey extends keyof TEntity & string,
>(
	binding: TableBinding<TEntity, PrimaryKey>,
	options: {
		perPage: number;
		cursor?: TEntity[PrimaryKey];
		cursorColumn?: PrimaryKey;
		direction?: 'asc' | 'desc';
	} & QueryOptions<TEntity>,
): Promise<CursorPaginatedResult<TEntity, TEntity[PrimaryKey]>> {
	const {
		perPage,
		cursor,
		cursorColumn = binding.table.primaryKey,
		direction = 'asc',
		where = {},
		whereNodes,
		...queryOptions
	} = options;

	if (!Number.isSafeInteger(perPage) || perPage <= 0) {
		throw new Error('Cursor page size must be a positive safe integer.');
	}

	const filters: WhereNode<TEntity>[] = [];

	if (Object.keys(where).length > 0) {
		filters.push({ kind: 'and', where });
	}

	filters.push(...(whereNodes ?? []));
	const cursorFilters: WhereNode<TEntity>[] = [{ kind: 'and', group: filters }];

	if (cursor !== undefined) {
		if (
			typeof cursor !== 'string' &&
			typeof cursor !== 'number' &&
			typeof cursor !== 'bigint' &&
			!(cursor instanceof Date)
		) {
			throw new QueryInputError('Cursor values must be a string, number, bigint or Date.');
		}

		const cursorWhere = keyWhere<TEntity>({
			[cursorColumn]: direction === 'asc' ? op({ gt: cursor }) : op({ lt: cursor }),
		});

		cursorFilters.push({ kind: 'and', where: cursorWhere });
	}

	const orderBy: Partial<Record<keyof TEntity & string, typeof direction>> = {};

	orderBy[cursorColumn] = direction;

	const rows = await findAllRows(binding, {
		...queryOptions,
		where: {},
		whereNodes: cursorFilters,
		orderBy,
		limit: capQueryLimit(options.limit, Math.min(Number.MAX_SAFE_INTEGER, perPage + 1)),
	});

	const hasMore = rows.length > perPage;

	const data = hasMore ? rows.slice(0, perPage) : rows;

	const nextCursor = hasMore ? (data[data.length - 1]?.[cursorColumn] ?? null) : null;

	const currentCursor = cursor ?? null;

	return {
		data,
		meta: {
			per_page: perPage,
			next_cursor: nextCursor,
			current_cursor: currentCursor,
			has_more: hasMore,
		},
	};
}

export async function keysetPaginateRows<
	TEntity extends object,
	PrimaryKey extends keyof TEntity & string,
>(
	binding: TableBinding<TEntity, PrimaryKey>,
	options: KeysetOptions<TEntity> & Omit<QueryOptions<TEntity>, 'orderBy' | 'limit' | 'offset'>,
): Promise<CursorPaginatedResult<TEntity, KeysetCursor>> {
	const order = validateKeyset(binding.table, options);

	if (
		options.joins?.length ||
		options.groupBy ||
		options.having ||
		'offset' in options ||
		'limit' in options
	) {
		throw new TypeError('Keyset pagination does not accept joined/grouped/offset/limited queries.');
	}

	if (options.select?.some((item) => item.as?.toLowerCase().startsWith(KEYSET_ALIAS_PREFIX))) {
		throw new TypeError('Projection conflicts with reserved keyset aliases.');
	}

	const filters: WhereNode<TEntity>[] = [...(options.whereNodes ?? [])];

	if (options.where) {
		filters.push({ kind: 'and', where: options.where });
	}

	const read: QueryOptions<TEntity> = {
		...options,
		where: {},
		orderBy: order,
		select: [
			...(options.select?.length
				? options.select
				: binding.table.columns.map((column) => ({
						kind: 'column' as const,
						table: binding.table.name,
						column,
					}))),
			...order.map((item, i) => ({
				kind: 'textColumn' as const,
				table: binding.table.name,
				column: item.column,
				as: `${KEYSET_ALIAS_PREFIX}${i}`,
			})),
		],
	};

	const limit = options.perPage + 1;

	const rows = options.cursor
		? await findRowsAfter(
				binding,
				read,
				filters,
				seekAfter<TEntity>(
					order.map(({ column, direction }) => seekColumn(binding.table, column, direction)),
					options.cursor.values,
				),
				limit,
			)
		: await findAllRows(binding, {
				...read,
				whereNodes: [{ kind: 'and', group: filters }],
				limit,
			});

	const entries = rows.map((row) => {
		// A fresh copy of the row; the keyset alias columns are removed from it below.
		const record = openRow(row);

		const values = order.map(({ column }, i) => {
			const key = `${KEYSET_ALIAS_PREFIX}${i}`;

			const value = record[key];

			delete record[key];

			if (value !== null && (typeof value !== 'string' || value.length > 4096)) {
				throw new TypeError('Keyset columns must contain bounded scalar values.');
			}

			if (value === null && holdsNoNull(binding.table, column)) {
				throw new TypeError(
					`Keyset column ${column} is declared without NULL, but a row of ${binding.table.name} holds one.`,
				);
			}

			return value;
		});

		return { record, values };
	});

	const hasMore = entries.length > options.perPage;

	const visible = entries.slice(0, options.perPage);

	const last = visible.at(-1);

	const nextCursor: KeysetCursor | null =
		hasMore && last ? { version: 1, order, values: last.values } : null;

	const data = visible.map(({ record }) => record);

	return {
		data,
		meta: {
			per_page: options.perPage,
			has_more: hasMore,
			next_cursor: nextCursor,
			current_cursor: options.cursor ?? null,
		},
	};
}
