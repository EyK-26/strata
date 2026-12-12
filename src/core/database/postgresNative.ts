import { SQL } from 'bun';

interface CreateBunSqlPoolOptions {
	url: string;
	max?: number;
	idleTimeout?: number;
	maxLifetime?: number;
	connectionTimeout?: number;
}

/** Only these spellings are parsed here; Bun reads every other form itself (`host:5432/app`). */
const POSTGRES_URL = /^postgres(?:ql)?:\/\//i;

/**
 * The database a `postgres://` or `postgresql://` URL names in its path, decoded; `undefined`
 * when it has no path or is any other form, which Bun parses itself: `postgres:5432/app` is the
 * host `postgres` to Bun, but the scheme `postgres:` to `new URL`.
 * Bun lets `PGDATABASE`, `PG_DATABASE` and a `dbname` query parameter replace the path, so
 * pools pass this name explicitly: the configured URL's database is the one connected to.
 * Surrounding whitespace is ignored, as Bun ignores it.
 */
function databaseNamedInUrl(input: string): string | undefined {
	const url = input.trim();

	if (!POSTGRES_URL.test(url)) {
		return undefined;
	}

	let parsed: URL;

	try {
		parsed = new URL(url);
	} catch {
		return undefined;
	}

	const path = parsed.pathname.slice(1);

	if (path === '') {
		return undefined;
	}

	try {
		return decodeURIComponent(path);
	} catch {
		throw new TypeError(
			'The PostgreSQL URL names its database with invalid percent-encoding. Encode the name with encodeURIComponent.',
		);
	}
}

/**
 * The URL and database a pool connects with: the URL without surrounding whitespace and, when it
 * names one, its database, pinned so that ambient `PG*` variables cannot replace it.
 */
function postgresUrlOptions(url: string): { url: string; database?: string } {
	const trimmed = url.trim();

	const database = databaseNamedInUrl(trimmed);

	return database === undefined ? { url: trimmed } : { url: trimmed, database };
}

function createNativePostgresPool(options: CreateBunSqlPoolOptions): InstanceType<typeof SQL> {
	if (!options.url.trim()) {
		throw new Error('DATABASE_URL is not configured. Set url before creating a Bun SQL pool.');
	}

	return new SQL({
		...postgresUrlOptions(options.url),
		max: options.max ?? 10,
		idleTimeout: options.idleTimeout ?? 30,
		maxLifetime: options.maxLifetime ?? 3600,
		connectionTimeout: options.connectionTimeout ?? 10,
	});
}

export type { CreateBunSqlPoolOptions };
export { createNativePostgresPool, databaseNamedInUrl, postgresUrlOptions };
