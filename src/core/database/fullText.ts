interface FullTextOptions {
	readonly config?: string;
}

type TextSearchQuery = string | (FullTextOptions & { readonly query: string });

type FullTextColumn<TEntity> = {
	[K in keyof TEntity & string]: unknown extends TEntity[K]
		? K
		: Extract<TEntity[K], string> extends never
			? never
			: K;
}[keyof TEntity & string];

function fullTextConfig(config: string = 'english'): string {
	if (
		typeof config !== 'string' ||
		!/^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)?$/.test(config)
	) {
		throw new TypeError('Full text config must name a PostgreSQL text search configuration.');
	}

	return config;
}

function fullTextColumns(columns: string | readonly string[]): string[] {
	const copied =
		typeof columns === 'string' ? [columns] : Array.isArray(columns) ? [...columns] : [];

	if (
		copied.length === 0 ||
		copied.some(
			(column) => typeof column !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(column),
		) ||
		new Set(copied).size !== copied.length
	) {
		throw new TypeError('Full text columns must be distinct, nonempty column identifiers.');
	}

	return copied;
}

function textSearchQuery(input: TextSearchQuery): { query: string; config: string } {
	const value = typeof input === 'string' ? { query: input } : input;

	if (
		!value ||
		typeof value !== 'object' ||
		Array.isArray(value) ||
		Object.keys(value).some((key) => key !== 'query' && key !== 'config') ||
		typeof value.query !== 'string'
	) {
		throw new TypeError('Full text search requires a query string and optional config.');
	}

	return { query: value.query, config: fullTextConfig(value.config) };
}

function fullTextSearch(
	columns: string | readonly string[],
	query: string,
	options: FullTextOptions = {},
): { columns: string[]; query: string; config: string } {
	if (
		!options ||
		typeof options !== 'object' ||
		Array.isArray(options) ||
		Object.keys(options).some((key) => key !== 'config')
	) {
		throw new TypeError('Invalid full text search options.');
	}

	return {
		columns: fullTextColumns(columns),
		...textSearchQuery({ query, config: options.config }),
	};
}

/** The immutable two-argument vector expression must match between GIN DDL and predicates. */
function fullTextVector(
	columns: string | readonly string[],
	config: string | undefined,
	quote: (column: string) => string,
): string {
	const text = fullTextColumns(columns)
		.map((column) => `coalesce(${quote(column)}, '')`)
		.join(" || ' ' || ");

	return `to_tsvector('${fullTextConfig(config)}', ${text})`;
}

export type { FullTextColumn, FullTextOptions, TextSearchQuery };
export { fullTextColumns, fullTextConfig, fullTextSearch, fullTextVector, textSearchQuery };
