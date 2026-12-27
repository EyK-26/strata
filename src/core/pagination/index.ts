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

/** Where the pages around one page are: paths with their query, on the application's own host. */
interface PageLinks {
	readonly previous: string | null;
	readonly next: string | null;
	/** Set when the page is past the end: the last page. */
	readonly last: string | null;
}

/** One page of a list, as `paginate()` returns it. */
interface Page<T> extends PaginatedResult<T> {
	/** The pages around this one, for the request it answers; the rest of its query is kept. */
	links(url: string): PageLinks;
}

function pageLinks({ page, last_page }: PaginationMeta, url: string): PageLinks {
	const to = (number: number) => {
		const target = new URL(url, 'http://localhost');

		target.searchParams.set('page', String(number));

		// One leading slash: with two, a browser would read what follows as a host.
		return target.pathname.replace(/^\/+/, '/') + target.search;
	};

	// A page past the end, such as one whose last record was deleted.
	const beyond = page > last_page;

	return {
		previous: page > 1 && !beyond ? to(page - 1) : null,
		next: page < last_page ? to(page + 1) : null,
		last: beyond ? to(last_page) : null,
	};
}

/** A page is plain data, which a route may return: its method is no part of what is sent. */
function paginated<T>(data: T[], meta: PaginationMeta): Page<T> {
	const result = { data, meta, links: (url: string) => pageLinks(meta, url) };

	Object.defineProperty(result, 'links', { enumerable: false });

	return result;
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

export type {
	CursorPaginatedResult,
	CursorPaginationMeta,
	Page,
	PageLinks,
	PaginatedResult,
	PaginationMeta,
};
export { buildPaginationMeta, paginated };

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
