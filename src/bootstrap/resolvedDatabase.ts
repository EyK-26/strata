import { assertBunSqlPoolOptions } from '@getstrata/core/database/bunSql';
import type { DatabaseConnectionOptions } from '@getstrata/core/database/session';

import { assertPostgresDatabaseUrl } from './databaseCommands';
import { assertResolvedDatabaseSecrets } from './secretsGuard';

/** Check the application's resolved connection before provisioning or opening a pool. */
export function assertRuntimeConnection(
	environment: Readonly<Record<string, string | undefined>>,
	connection: DatabaseConnectionOptions,
): void {
	assertPostgresDatabaseUrl(connection.url, 'The application database configuration');
	assertBunSqlPoolOptions(connection);
	assertResolvedDatabaseSecrets(environment, connection.url);
}
