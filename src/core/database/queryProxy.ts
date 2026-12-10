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

	// The target is only a callable shell (any function works; the traps never invoke it): `apply`
	// and `get` forward every call and property read to the live connection, so the proxy
	// implements SqlDatabaseConnection dynamically.
	return new Proxy(resolveDatabase as unknown as SqlDatabaseConnection, {
		apply(_target, _thisArg, args) {
			return Reflect.apply(resolveDatabase(), undefined, args);
		},
		get(_target, property) {
			const connection = resolveDatabaseForProperty(property);

			const value: unknown = Reflect.get(connection, property);

			return typeof value === 'function' ? value.bind(connection) : value;
		},
	});
}

export { createDatabaseQueryProxy };
