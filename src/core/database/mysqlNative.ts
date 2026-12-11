import { missingOptionalPeer } from '../runtime/optionalPeer.ts';

type MysqlPromiseModule = {
	createPool: (config: {
		uri: string;
		timezone: string;
		supportBigNumbers: true;
		bigNumberStrings: false;
		connectionLimit?: number;
	}) => MysqlPool;
};

type MysqlExecutable = {
	execute: (sql: string, params?: unknown[]) => Promise<[unknown, unknown]>;
	query?: (sql: string) => Promise<[unknown, unknown]>;
	end?: () => Promise<void>;
	getConnection?: () => Promise<MysqlPoolConnection>;
};

type MysqlPool = MysqlExecutable & {
	end(): Promise<void>;
	/** mysql2 emits each new core (callback-API) connection, which exposes `query(sql, callback)`. */
	on(event: 'connection', listener: (connection: RawPoolConnection) => void): void;
};

type MysqlSocket = {
	readonly closed?: boolean;
	once(event: 'close', listener: () => void): unknown;
	removeListener(event: 'close', listener: () => void): unknown;
};

type MysqlPoolConnection = MysqlExecutable & {
	readonly connection?: { readonly stream?: MysqlSocket };
	beginTransaction(): Promise<void>;
	commit(): Promise<void>;
	rollback(): Promise<void>;
	release(): void;
	destroy(): void;
};

const MYSQL_SESSION_UTC = "SET time_zone = '+00:00'";

type RawPoolConnection = {
	query: (sql: string, callback: (error: unknown) => void) => unknown;
};

let mysqlModule: MysqlPromiseModule | undefined;

let mysqlPending: Promise<MysqlPromiseModule> | undefined;

let importMysql: () => Promise<unknown> = defaultImportMysql;

async function defaultImportMysql(): Promise<unknown> {
	return import('mysql2/promise');
}

function resetMysqlLoaderForTests(importer?: () => Promise<unknown>): void {
	mysqlModule = undefined;
	mysqlPending = undefined;
	importMysql = importer ?? defaultImportMysql;
}

/** A loaded module (or its CJS `default`) is usable once it exposes a `createPool` function. */
function exposesCreatePool(value: unknown): value is MysqlPromiseModule {
	return (
		(typeof value === 'object' || typeof value === 'function') &&
		value !== null &&
		'createPool' in value &&
		typeof value.createPool === 'function'
	);
}

function mysqlApi(mod: unknown): MysqlPromiseModule {
	if (exposesCreatePool(mod)) {
		return mod;
	}

	if (
		(typeof mod === 'object' || typeof mod === 'function') &&
		mod !== null &&
		'default' in mod &&
		exposesCreatePool(mod.default)
	) {
		return mod.default;
	}

	throw new Error('mysql2/promise did not export createPool.');
}

async function loadMysql(): Promise<MysqlPromiseModule> {
	if (mysqlModule) {
		return mysqlModule;
	}

	if (!mysqlPending) {
		mysqlPending = (async () => {
			let mod: unknown;

			try {
				mod = await importMysql();
			} catch (error: unknown) {
				mysqlPending = undefined;
				throw missingOptionalPeer('mysql2', 'to open a MySQL connection', error);
			}
			try {
				mysqlModule = mysqlApi(mod);

				return mysqlModule;
			} catch (error: unknown) {
				mysqlPending = undefined;
				throw error;
			}
		})();
	}

	return mysqlPending;
}

/**
 * The single place mysql2 results take the caller's row type: a SELECT yields an array of
 * row objects, a write yields one ResultSetHeader object. The driver cannot check the shape
 * `T` names, so the values are passed through unchanged.
 */
function rowsFromResult<T>(result: unknown): T[] {
	const rows: unknown[] = Array.isArray(result)
		? result
		: result && typeof result === 'object'
			? [result]
			: [];

	return rows as T[];
}

async function executeMysql<T>(
	target: MysqlExecutable,
	query: string,
	params: readonly unknown[],
): Promise<T[]> {
	// Savepoints and some DDL cannot use MySQL's prepared-statement protocol.
	// Parameterized operations still use execute() for bound values.
	const [result] =
		params.length === 0 && target.query
			? await target.query(query)
			: await target.execute(query, [...params]);

	return rowsFromResult<T>(result);
}

function pinSessionToUtc(connection: RawPoolConnection): void {
	connection.query(MYSQL_SESSION_UTC, (error) => {
		if (error) {
			console.warn(
				'[mysql] Could not set the session time zone to UTC; DATETIME comparisons may drift.',
			);
		}
	});
}

function createPoolFromModule(mysql: MysqlPromiseModule, url: string, max?: number): MysqlPool {
	// UTC on both sides: the driver parses DATETIME as UTC and NOW() runs in a UTC session.
	const pool = mysql.createPool({
		uri: url,
		timezone: 'Z',
		supportBigNumbers: true,
		bigNumberStrings: false,
		...(max === undefined ? {} : { connectionLimit: max }),
	});

	pool.on('connection', (connection) => {
		pinSessionToUtc(connection);
	});

	return pool;
}

async function createMysqlPool(url: string, max?: number): Promise<MysqlPool> {
	return createPoolFromModule(await loadMysql(), url, max);
}

export type { MysqlExecutable, MysqlPool, MysqlPoolConnection, MysqlSocket };
export { createMysqlPool, executeMysql, loadMysql, resetMysqlLoaderForTests };
