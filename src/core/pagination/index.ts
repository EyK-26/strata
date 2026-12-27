interface PaginationMeta {
	page: number;
	per_page: number;
	total: number;
	last_page: number;
}

interface PaginatedResult<T> {
	data: T[];
	meta: PaginationMeta;
}

interface CursorPaginationMeta<Cursor = unknown> {
	per_page: number;
	next_cursor: Cursor | null;
	/** The supplied boundary for this page, not a cursor for reverse navigation. */
	current_cursor: Cursor | null;
	has_more: boolean;
}

interface CursorPaginatedResult<T, Cursor = unknown> {
	data: T[];
	meta: CursorPaginationMeta<Cursor>;
}

function buildPaginationMeta(input: {
	page: number;
	perPage: number;
	total: number;
}): PaginationMeta {
	const lastPage = Math.max(1, Math.ceil(input.total / input.perPage));

	return {
		page: input.page,
		per_page: input.perPage,
		total: input.total,
		last_page: lastPage,
	};
}

export type { CursorPaginatedResult, CursorPaginationMeta, PaginatedResult, PaginationMeta };
export { buildPaginationMeta };

/** Ordering columns are scalar fields; a NULL sorts above every value. */
type KeysetColumn<TEntity> = {
	[K in keyof TEntity & string]: NonNullable<TEntity[K]> extends string | number | bigint | Date
		? K
		: never;
}[keyof TEntity & string];

interface KeysetCursor {
	version: 1;
	order: Array<{ column: string; direction: 'asc' | 'desc' }>;
	values: (string | null)[];
}

interface KeysetOptions<TEntity> {
	perPage: number;
	/** Directions as `orderBy` takes them; ascending when omitted. */
	orderBy: readonly {
		column: KeysetColumn<TEntity>;
		direction?: 'ASC' | 'DESC' | 'asc' | 'desc';
	}[];
	cursor?: KeysetCursor;
}

export type { KeysetColumn, KeysetCursor, KeysetOptions };
