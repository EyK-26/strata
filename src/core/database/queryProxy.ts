import { getActiveDatabaseConnection } from './connectionContext';
import type { DatabaseConnection, SqlDatabaseConnection } from './connectionContracts';

const POOL_CONNECTION_METHODS = new Set(['begin', 'close', 'connect']);

function createDatabaseQueryProxy(pool: SqlDatabaseConnection): SqlDatabaseConnection {
	function resolveDatabase(): SqlDatabaseConnection {
		return getActiveDatabaseConnection(pool) as SqlDatabaseConnection;
	}

	function resolveDatabaseForProperty(
		property: string | symbol,
	): SqlDatabaseConnection | DatabaseConnection {
		if (typeof property === 'string' && POOL_CONNECTION_METHODS.has(property)) {
			return pool;
		}

		return resolveDatabase();
	}

	// Calls reach the target, which forwards them to the live connection. The `get` trap serves
	// every property read the same way, so the target's own `unsafe` is never read; it is the
	// pool's method only so the target is a genuine SqlDatabaseConnection.
	const query = Object.assign(
		(strings: TemplateStringsArray, ...values: unknown[]): Promise<unknown[]> =>
			resolveDatabase()(strings, ...values),
		{ unsafe: pool.unsafe },
	);

	return new Proxy<SqlDatabaseConnection>(query, {
		get(_target, property) {
			const connection = resolveDatabaseForProperty(property);

			const value: unknown = Reflect.get(connection, property);

			return typeof value === 'function' ? value.bind(connection) : value;
		},
	});
}

export { createDatabaseQueryProxy };
