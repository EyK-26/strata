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
 */
function databaseNamedInUrl(url: string): string | undefined {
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

function createNativePostgresPool(options: CreateBunSqlPoolOptions): InstanceType<typeof SQL> {
	if (!options.url) {
		throw new Error('DATABASE_URL is not configured. Set url before creating a Bun SQL pool.');
	}

	const database = databaseNamedInUrl(options.url);

	return new SQL({
		url: options.url,
		...(database === undefined ? {} : { database }),
		max: options.max ?? 10,
		idleTimeout: options.idleTimeout ?? 30,
		maxLifetime: options.maxLifetime ?? 3600,
		connectionTimeout: options.connectionTimeout ?? 10,
	});
}

export type { CreateBunSqlPoolOptions };
export { createNativePostgresPool, databaseNamedInUrl };
