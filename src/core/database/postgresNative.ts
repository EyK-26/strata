import { SQL } from 'bun';

import { postgresServerError } from './postgresCodes';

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
function postgresUrlOptions(url: string): {
	url: string;
	database?: string;
	username?: string;
	password?: string | (() => string);
} {
	const trimmed = url.trim();

	const database = databaseNamedInUrl(trimmed);

	const options = database === undefined ? { url: trimmed } : { url: trimmed, database };

	if (!POSTGRES_URL.test(trimmed)) {
		return options;
	}

	let parsed: URL;

	try {
		parsed = new URL(trimmed);
	} catch {
		return options;
	}

	if (!parsed.username) {
		return options;
	}

	let username: string;

	let password: string;

	try {
		username = decodeURIComponent(parsed.username);
		password = decodeURIComponent(parsed.password);
	} catch {
		throw new TypeError('The PostgreSQL URL has invalid percent-encoding in its credentials.');
	}

	// An empty string lets Bun fall back to PGPASSWORD. A password provider pins an
	// intentionally empty password, supporting local trust/certificate authentication.
	return { ...options, username, password: password || (() => '') };
}

function poolSetting(name: string, value: number, maximum: number, minimum = 0): number {
	if (!Number.isFinite(value) || value < minimum || value > maximum) {
		throw new RangeError(`PostgreSQL pool ${name} must be between ${minimum} and ${maximum}.`);
	}

	return value;
}

function resolveNativePostgresOptions(options: CreateBunSqlPoolOptions) {
	if (!options.url.trim()) {
		throw new Error('DATABASE_URL is not configured. Set url before creating a Bun SQL pool.');
	}

	const max = poolSetting('max', options.max ?? 10, 2_147_483_648, 1);

	if (!Number.isInteger(max)) {
		throw new RangeError('PostgreSQL pool max must be an integer.');
	}

	// Match Bun SQL's supported range, validating before constructing the native client.
	const maximumSeconds = 2_147_483_648;

	return {
		...postgresUrlOptions(options.url),
		max,
		idleTimeout: poolSetting('idleTimeout', options.idleTimeout ?? 30, maximumSeconds),
		maxLifetime: poolSetting('maxLifetime', options.maxLifetime ?? 3600, maximumSeconds),
		connectionTimeout: poolSetting(
			'connectionTimeout',
			options.connectionTimeout ?? 10,
			maximumSeconds,
		),
	};
}

/** Well below the request deadline, so that a full pool answers 503 instead of 504. */
const DEFAULT_POOL_TIMEOUT_SECONDS = 3;

function poolTimeoutMilliseconds(seconds = DEFAULT_POOL_TIMEOUT_SECONDS): number {
	if (
		typeof seconds !== 'number' ||
		!Number.isFinite(seconds) ||
		seconds < 0.001 ||
		seconds * 1000 > 2_147_483_647
	) {
		throw new RangeError('PostgreSQL poolTimeout must be between 0.001 and 2147483.647 seconds.');
	}

	return Math.ceil(seconds * 1000);
}

/** Validate the application's database settings without constructing a SQL client. */
function assertBunSqlPoolOptions(
	options: CreateBunSqlPoolOptions & { poolTimeout?: number },
): void {
	poolTimeoutMilliseconds(options.poolTimeout);
	resolveNativePostgresOptions(options);
}

function createBunSqlPool(options: CreateBunSqlPoolOptions): InstanceType<typeof SQL> {
	return new SQL(resolveNativePostgresOptions(options));
}

/** PostgreSQL's own answer that COMMIT failed on a constraint, a conflict or a deadlock: nothing was saved. */
function isPostgresRollbackReply(connection: unknown, error: unknown): boolean {
	// A lookalike failure from an injected adapter is not a PostgreSQL reply.
	if (!(connection instanceof SQL) || !(error instanceof SQL.PostgresError)) {
		return false;
	}

	const code: unknown = Object.getOwnPropertyDescriptor(error, 'code')?.value;

	const sqlState: unknown = Object.getOwnPropertyDescriptor(error, 'errno')?.value;

	return (
		code === postgresServerError &&
		typeof sqlState === 'string' &&
		/^(?:23[0-9A-Z]{3}|40001|40P01)$/.test(sqlState)
	);
}

/**
 * BEGIN and one statement in a single flight. Only Bun's extended protocol is pipelined, which a
 * tagged template uses even without parameters (`unsafe('BEGIN')` waits for its own reply).
 * Both queries are started here, in this order. `undefined` when the handle cannot do that.
 */
function sendBehindBegin(
	connection: unknown,
	beginSql: string,
	opening: { readonly text: string; readonly params: readonly unknown[] },
) {
	// A parameterless statement would be a simple query as well.
	if (!(connection instanceof SQL) || beginSql !== 'BEGIN' || opening.params.length === 0) {
		return undefined;
	}

	const begun = connection`BEGIN`.execute();

	const opened = connection.unsafe(opening.text, [...opening.params]).execute();

	return { begun, opened };
}

export type { CreateBunSqlPoolOptions };
export {
	assertBunSqlPoolOptions,
	createBunSqlPool,
	databaseNamedInUrl,
	DEFAULT_POOL_TIMEOUT_SECONDS,
	isPostgresRollbackReply,
	postgresUrlOptions,
	poolTimeoutMilliseconds,
	resolveNativePostgresOptions,
	sendBehindBegin,
};
